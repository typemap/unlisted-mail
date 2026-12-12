//! SMTP submission through lettre (rustls, platform certificate verifier). Credentials are only
//! held in memory for the duration of the call.

use crate::error::{AppError, AppResult};
use crate::tls;
use crate::types::{Security, ServerConfig};
use lettre::address::Envelope;
use lettre::transport::smtp::authentication::{Credentials, Mechanism};
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, AsyncTransport, Tokio1Executor};
use std::time::Duration;

pub fn transport(cfg: &ServerConfig, password: &str) -> AppResult<AsyncSmtpTransport<Tokio1Executor>> {
    build_transport(cfg, Credentials::new(cfg.username.clone(), password.to_string()), vec![Mechanism::Plain, Mechanism::Login])
}

/// Transport authenticating with SASL XOAUTH2 (the "password" is the OAuth access token).
pub fn transport_oauth(cfg: &ServerConfig, user: &str, access_token: &str) -> AppResult<AsyncSmtpTransport<Tokio1Executor>> {
    build_transport(cfg, Credentials::new(user.to_string(), access_token.to_string()), vec![Mechanism::Xoauth2])
}

fn build_transport(cfg: &ServerConfig, creds: Credentials, mechanisms: Vec<Mechanism>) -> AppResult<AsyncSmtpTransport<Tokio1Executor>> {
    if cfg.smtp_host.trim().is_empty() {
        return Err(AppError::invalid("SMTP host is empty"));
    }
    let mut params = TlsParameters::builder(cfg.smtp_host.clone());
    if tls::accept_invalid_certs() {
        params = params.dangerous_accept_invalid_certs(true).dangerous_accept_invalid_hostnames(true);
    }
    let params = params
        .build_rustls()
        .map_err(|e| AppError::new(crate::error::ErrorCode::Tls, format!("smtp tls setup: {e}")))?;
    let tls = match cfg.smtp_security {
        Security::Tls => Tls::Wrapper(params),
        Security::Starttls => Tls::Required(params),
    };
    Ok(AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(cfg.smtp_host.clone())
        .port(cfg.smtp_port)
        .tls(tls)
        .credentials(creds)
        .authentication(mechanisms)
        .timeout(Some(Duration::from_secs(30)))
        .build())
}

pub async fn test(cfg: &ServerConfig, password: &str) -> AppResult<()> {
    let t = transport(cfg, password)?;
    match t.test_connection().await {
        Ok(true) => Ok(()),
        Ok(false) => Err(AppError::network("SMTP server did not accept the connection")),
        Err(e) => Err(e.into()),
    }
}

pub async fn send_raw(cfg: &ServerConfig, password: &str, from: &str, to: &[String], raw: &[u8]) -> AppResult<()> {
    let from_addr: lettre::Address = from.parse().map_err(|_| AppError::invalid("invalid sender address"))?;
    let tos = to
        .iter()
        .map(|a| a.parse::<lettre::Address>().map_err(|_| AppError::invalid(format!("invalid recipient: {a}"))))
        .collect::<AppResult<Vec<_>>>()?;
    let envelope = Envelope::new(Some(from_addr), tos).map_err(|e| AppError::invalid(format!("envelope: {e}")))?;
    let t = transport(cfg, password)?;
    t.send_raw(&envelope, raw).await?;
    Ok(())
}

/// SMTP reply codes that mean "credentials / token not accepted".
fn smtp_error(e: lettre::transport::smtp::Error) -> AppError {
    let auth = e.status().is_some_and(|c| matches!(c.to_string().as_str(), "535" | "534" | "530" | "454" | "334"));
    if auth {
        AppError::new(crate::error::ErrorCode::AuthFailed, "the SMTP server rejected the sign-in")
    } else {
        e.into()
    }
}

/// Send with an OAuth access token; if the server rejects it, refresh once and retry.
pub async fn send_raw_oauth(cfg: &ServerConfig, user: &str, tokens: &crate::oauth::TokenManager, from: &str, to: &[String], raw: &[u8]) -> AppResult<()> {
    let from_addr: lettre::Address = from.parse().map_err(|_| AppError::invalid("invalid sender address"))?;
    let tos = to
        .iter()
        .map(|a| a.parse::<lettre::Address>().map_err(|_| AppError::invalid(format!("invalid recipient: {a}"))))
        .collect::<AppResult<Vec<_>>>()?;
    let envelope = Envelope::new(Some(from_addr), tos).map_err(|e| AppError::invalid(format!("envelope: {e}")))?;
    let mut token = tokens.access_token().await?;
    for attempt in 0..2 {
        let t = transport_oauth(cfg, user, &token)?;
        match t.send_raw(&envelope, raw).await {
            Ok(_) => return Ok(()),
            Err(e) => {
                let err = smtp_error(e);
                if err.code == crate::error::ErrorCode::AuthFailed && attempt == 0 {
                    token = tokens.force_refresh().await?;
                } else {
                    return Err(err);
                }
            }
        }
    }
    Err(AppError::new(crate::error::ErrorCode::AuthFailed, "the SMTP server rejected the sign-in"))
}
