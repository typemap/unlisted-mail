//! Application error type. Serialized to the UI as `{ code, message }` (see docs/DESKTOP.md).
//! Messages must never contain secrets or message content.

use serde::Serialize;
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ErrorCode {
    AuthFailed,
    Network,
    Tls,
    NotFound,
    InvalidInput,
    Server,
    Storage,
    Cancelled,
    Internal,
    /// unlisted sign-in: the password is right, a 2FA code (or recovery code) is needed.
    TotpRequired,
    /// unlisted sign-in: the 2FA / recovery code was not accepted.
    TotpInvalid,
    /// Too many sign-in attempts (see `retry_after_seconds`).
    RateLimited,
    /// OAuth sign-in was cancelled (`cancel_oauth`, timeout, or a newer sign-in replaced it).
    OauthCancelled,
    /// The user refused consent in the browser.
    OauthDenied,
    /// No OAuth client id is compiled into this build for the provider.
    OauthUnavailable,
}

#[derive(Debug, Clone, Serialize, TS, thiserror::Error)]
#[error("{code:?}: {message}")]
#[ts(export)]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(rename = "retryAfterSeconds", skip_serializing_if = "Option::is_none")]
    #[ts(optional, rename = "retryAfterSeconds")]
    pub retry_after_seconds: Option<u32>,
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), retry_after_seconds: None }
    }
    pub fn with_retry_after(mut self, seconds: Option<u32>) -> Self {
        self.retry_after_seconds = seconds;
        self
    }
    pub fn invalid(m: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidInput, m)
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, m)
    }
    pub fn internal(m: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, m)
    }
    pub fn storage(m: impl Into<String>) -> Self {
        Self::new(ErrorCode::Storage, m)
    }
    pub fn network(m: impl Into<String>) -> Self {
        Self::new(ErrorCode::Network, m)
    }
    pub fn server(m: impl Into<String>) -> Self {
        Self::new(ErrorCode::Server, m)
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(e: rusqlite::Error) -> Self {
        // rusqlite errors can echo SQL text but never bound values.
        Self::storage(format!("database error: {e}"))
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        use std::io::ErrorKind::*;
        match e.kind() {
            NotFound => Self::not_found(format!("io: {e}")),
            ConnectionRefused | ConnectionReset | ConnectionAborted | TimedOut | UnexpectedEof
            | BrokenPipe | NotConnected | AddrNotAvailable => Self::network(format!("io: {e}")),
            InvalidData => Self::new(ErrorCode::Tls, format!("io: {e}")),
            _ => Self::internal(format!("io: {e}")),
        }
    }
}

impl From<async_imap::error::Error> for AppError {
    fn from(e: async_imap::error::Error) -> Self {
        use async_imap::error::Error as E;
        match e {
            E::Io(io) => io.into(),
            E::No(m) | E::Bad(m) => {
                let lower = m.to_ascii_lowercase();
                if lower.contains("auth") || lower.contains("login") || lower.contains("password")
                    || lower.contains("credential")
                {
                    Self::new(ErrorCode::AuthFailed, "the server rejected the credentials")
                } else {
                    Self::server(format!("imap: {m}"))
                }
            }
            E::ConnectionLost => Self::network("IMAP connection lost"),
            other => Self::server(format!("imap: {other}")),
        }
    }
}

impl From<lettre::transport::smtp::Error> for AppError {
    fn from(e: lettre::transport::smtp::Error) -> Self {
        if e.is_permanent() || e.is_transient() {
            let msg = e.to_string();
            let lower = msg.to_ascii_lowercase();
            if lower.contains("authentication") || lower.contains("credentials") {
                return Self::new(ErrorCode::AuthFailed, "the SMTP server rejected the credentials");
            }
            return Self::server(format!("smtp: {msg}"));
        }
        if e.is_tls() {
            return Self::new(ErrorCode::Tls, format!("smtp tls: {e}"));
        }
        Self::network(format!("smtp: {e}"))
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        Self::internal(format!("json: {e}"))
    }
}

impl From<tokio::task::JoinError> for AppError {
    fn from(e: tokio::task::JoinError) -> Self {
        Self::internal(format!("task: {e}"))
    }
}
