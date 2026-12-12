//! OAuth 2.0 sign-in for Gmail and Outlook (docs/DESKTOP.md v1.3).
//!
//! Authorization code + PKCE (S256) with a one-shot loopback redirect listener on `127.0.0.1:<random>`.
//! The authorization URL is opened in the system browser (never a webview). The account address comes
//! from the ID token, not from the UI. The refresh token lives in the credential store; access tokens
//! only in memory and are refreshed 60 s before they expire. Tokens, codes and the PKCE verifier are
//! never logged (the types that hold them have redacting `Debug` impls).
//!
//! ID token trust: the token is received directly from the provider's token endpoint over TLS in
//! exchange for the code, so (OpenID Connect Core 3.1.3.7) the TLS server authentication stands in for a
//! signature check. `iss`, `aud`, `exp`, `nonce` and (Google) `email_verified` are still verified.

use crate::error::{AppError, AppResult, ErrorCode};
use crate::secrets::SecretStore;
use crate::types::{OAuthProvider, Provider, Security, ServerConfig};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use rand::RngCore;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

/// Refresh the access token this long before it expires.
pub const REFRESH_MARGIN: Duration = Duration::from_secs(60);
/// How long the browser has to complete the sign-in.
pub const FLOW_TIMEOUT: Duration = Duration::from_secs(300);

const MAX_REQUEST_HEAD: usize = 8 * 1024;
const MS_CONSUMER_DOMAINS: &[&str] = &["outlook.com", "hotmail.com", "live.com", "msn.com", "outlook.it", "hotmail.it"];

/// Credential-store key of an account's refresh token.
pub fn refresh_key(account_id: &str) -> String {
    format!("oauth:{account_id}")
}

/// Which OAuth provider (if any) serves an address, judged by domain only.
pub fn provider_for_email(email: &str) -> Option<OAuthProvider> {
    let domain = crate::presets::domain_of(email)?;
    match domain.as_str() {
        "gmail.com" | "googlemail.com" => Some(OAuthProvider::Google),
        d if MS_CONSUMER_DOMAINS.contains(&d) => Some(OAuthProvider::Microsoft),
        _ => None,
    }
}

/// The account `Provider` label for an OAuth provider.
pub fn account_provider(p: OAuthProvider) -> Provider {
    match p {
        OAuthProvider::Google => Provider::Gmail,
        OAuthProvider::Microsoft => Provider::Outlook,
    }
}

/// The OAuth provider an account of this `Provider` signs in with.
pub fn oauth_for_account(p: Provider) -> Option<OAuthProvider> {
    match p {
        Provider::Gmail => Some(OAuthProvider::Google),
        Provider::Outlook => Some(OAuthProvider::Microsoft),
        _ => None,
    }
}

// ---------------------------------------------------------------- configuration

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IssuerRule {
    Exact(Vec<String>),
    /// `https://login.microsoftonline.com/<tenant id>/v2.0`
    MicrosoftTenant,
}

#[derive(Clone)]
pub struct ProviderConfig {
    pub provider: OAuthProvider,
    pub client_id: String,
    pub client_secret: Option<String>,
    /// May contain `{tenant}` (Microsoft).
    pub auth_url: String,
    pub token_url: String,
    /// Space separated.
    pub scopes: String,
    /// Extra authorization request parameters (e.g. `access_type=offline`).
    pub extra_auth_params: Vec<(String, String)>,
    pub issuers: IssuerRule,
    /// IMAP/SMTP endpoints of the provider (`username` is replaced by the account address).
    pub server: ServerConfig,
}

impl std::fmt::Debug for ProviderConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderConfig").field("provider", &self.provider).finish_non_exhaustive()
    }
}

impl ProviderConfig {
    pub fn issuer_ok(&self, iss: &str) -> bool {
        match &self.issuers {
            IssuerRule::Exact(list) => list.iter().any(|i| i == iss),
            IssuerRule::MicrosoftTenant => iss.starts_with("https://login.microsoftonline.com/") && iss.ends_with("/v2.0"),
        }
    }

    /// Fill `{tenant}`: personal Microsoft domains use `consumers`, everything else `common`.
    fn resolved(&self, hint: Option<&str>) -> ProviderConfig {
        let tenant = match hint.and_then(crate::presets::domain_of) {
            Some(d) if MS_CONSUMER_DOMAINS.contains(&d.as_str()) => "consumers",
            _ => "common",
        };
        let mut c = self.clone();
        c.auth_url = c.auth_url.replace("{tenant}", tenant);
        c.token_url = c.token_url.replace("{tenant}", tenant);
        c
    }

    fn server_for(&self, email: &str) -> ServerConfig {
        ServerConfig { username: email.to_string(), ..self.server.clone() }
    }
}

/// Client ids baked into this build (plus env overrides in debug builds).
#[derive(Clone, Default)]
pub struct ClientIds {
    pub google_id: Option<String>,
    pub google_secret: Option<String>,
    pub microsoft_id: Option<String>,
}

fn pick(compiled: Option<&'static str>, _runtime_var: &str) -> Option<String> {
    #[cfg(debug_assertions)]
    if let Ok(v) = std::env::var(_runtime_var) {
        if !v.trim().is_empty() {
            return Some(v.trim().to_string());
        }
    }
    compiled.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

impl ClientIds {
    pub fn compiled() -> Self {
        Self {
            google_id: pick(option_env!("UM_OAUTH_GOOGLE_CLIENT_ID"), "UNLISTED_GOOGLE_CLIENT_ID"),
            google_secret: pick(option_env!("UM_OAUTH_GOOGLE_CLIENT_SECRET"), "UNLISTED_GOOGLE_CLIENT_SECRET"),
            microsoft_id: pick(option_env!("UM_OAUTH_MS_CLIENT_ID"), "UNLISTED_MS_CLIENT_ID"),
        }
    }
}

#[derive(Clone, Default, Debug)]
pub struct Registry {
    pub google: Option<ProviderConfig>,
    pub microsoft: Option<ProviderConfig>,
}

impl Registry {
    pub fn from_client_ids(ids: &ClientIds) -> Self {
        let google = ids.google_id.as_ref().map(|id| ProviderConfig {
            provider: OAuthProvider::Google,
            client_id: id.clone(),
            client_secret: ids.google_secret.clone(),
            auth_url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            token_url: "https://oauth2.googleapis.com/token".into(),
            scopes: "https://mail.google.com/ openid email profile".into(),
            extra_auth_params: vec![("access_type".into(), "offline".into()), ("prompt".into(), "consent".into())],
            issuers: IssuerRule::Exact(vec!["https://accounts.google.com".into(), "accounts.google.com".into()]),
            server: ServerConfig {
                imap_host: "imap.gmail.com".into(),
                imap_port: 993,
                imap_security: Security::Tls,
                smtp_host: "smtp.gmail.com".into(),
                smtp_port: 465,
                smtp_security: Security::Tls,
                username: String::new(),
            },
        });
        let microsoft = ids.microsoft_id.as_ref().map(|id| ProviderConfig {
            provider: OAuthProvider::Microsoft,
            client_id: id.clone(),
            client_secret: None,
            auth_url: "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize".into(),
            token_url: "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token".into(),
            scopes: "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access openid email".into(),
            extra_auth_params: vec![],
            issuers: IssuerRule::MicrosoftTenant,
            server: ServerConfig {
                imap_host: "outlook.office365.com".into(),
                imap_port: 993,
                imap_security: Security::Tls,
                smtp_host: "smtp-mail.outlook.com".into(),
                smtp_port: 587,
                smtp_security: Security::Starttls,
                username: String::new(),
            },
        });
        Self { google, microsoft }
    }

    pub fn compiled() -> Self {
        Self::from_client_ids(&ClientIds::compiled())
    }

    pub fn available(&self, p: OAuthProvider) -> bool {
        match p {
            OAuthProvider::Google => self.google.is_some(),
            OAuthProvider::Microsoft => self.microsoft.is_some(),
        }
    }

    /// The configuration for `p`, with the Microsoft tenant resolved from `hint` (an address or none).
    pub fn get(&self, p: OAuthProvider, hint: Option<&str>) -> Option<ProviderConfig> {
        let c = match p {
            OAuthProvider::Google => self.google.as_ref(),
            OAuthProvider::Microsoft => self.microsoft.as_ref(),
        }?;
        Some(c.resolved(hint))
    }
}

// ---------------------------------------------------------------- PKCE and URLs

pub fn random_urlsafe(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut b);
    URL_SAFE_NO_PAD.encode(b)
}

pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

impl std::fmt::Debug for Pkce {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Pkce(..)")
    }
}

pub fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

impl Pkce {
    /// 32 random bytes -> a 43 character verifier (RFC 7636 section 4.1).
    pub fn generate() -> Self {
        let verifier = random_urlsafe(32);
        let challenge = challenge_for(&verifier);
        Self { verifier, challenge }
    }
}

pub fn build_auth_url(
    cfg: &ProviderConfig,
    redirect_uri: &str,
    state: &str,
    nonce: &str,
    challenge: &str,
    login_hint: Option<&str>,
) -> AppResult<String> {
    let mut url = url::Url::parse(&cfg.auth_url).map_err(|e| AppError::internal(format!("authorization url: {e}")))?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("client_id", &cfg.client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", &cfg.scopes)
            .append_pair("state", state)
            .append_pair("nonce", nonce)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256");
        for (k, v) in &cfg.extra_auth_params {
            q.append_pair(k, v);
        }
        if let Some(h) = login_hint {
            q.append_pair("login_hint", h);
        }
    }
    Ok(url.to_string())
}

// ---------------------------------------------------------------- loopback listener

#[derive(Debug, PartialEq, Eq)]
pub enum Callback {
    /// A valid redirect carrying the authorization code.
    Code(String),
    /// A valid redirect (state matched) carrying `error=...`.
    Error(String),
    /// Not our redirect: answer with this HTTP status and keep listening.
    Ignore(u16),
}

fn ct_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Parse the request head of a loopback hit. Only `GET /` on the exact loopback host with the right
/// `state` is accepted.
pub fn parse_callback(head: &str, port: u16, expected_state: &str) -> Callback {
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split(' ');
    let (method, target, version) = (parts.next(), parts.next(), parts.next());
    let (Some("GET"), Some(target), Some(v)) = (method, target, version) else { return Callback::Ignore(405) };
    if !v.starts_with("HTTP/1.") {
        return Callback::Ignore(400);
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/" {
        return Callback::Ignore(404);
    }
    // DNS rebinding guard: the browser must have addressed the loopback address we bound.
    let host_ok = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.eq_ignore_ascii_case("host"))
        .map(|(_, v)| v.trim().to_ascii_lowercase())
        .is_some_and(|h| h == format!("127.0.0.1:{port}") || h == format!("localhost:{port}"));
    if !host_ok {
        return Callback::Ignore(400);
    }
    let mut state = None;
    let mut code = None;
    let mut error = None;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match k.as_ref() {
            "state" => state = Some(v.into_owned()),
            "code" => code = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            _ => {}
        }
    }
    if !state.as_deref().is_some_and(|s| ct_eq(s, expected_state)) {
        return Callback::Ignore(400);
    }
    if let Some(e) = error {
        return Callback::Error(e);
    }
    match code {
        Some(c) if !c.is_empty() && c.len() <= 4096 => Callback::Code(c),
        _ => Callback::Ignore(400),
    }
}

const PAGE_CSS: &str = "html{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1220;color:#e8edf5;font:16px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#9fb0c7}i{display:block;width:2.5rem;height:2.5rem;margin:0 auto 1rem;border-radius:50%;background:#34d399}i.err{background:#f87171}";

fn page(ok: bool) -> String {
    let (cls, title, body) = if ok {
        ("", "Signed in", "You can close this tab and return to unlisted Mail.")
    } else {
        ("err", "Sign-in was not completed", "You can close this tab and return to unlisted Mail.")
    };
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>unlisted Mail</title><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><style>{PAGE_CSS}</style></head><body><main><i class=\"{cls}\"></i><h1>{title}</h1><p>{body}</p></main></body></html>"
    )
}

async fn respond(stream: &mut TcpStream, status: u16, body: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Error",
    };
    let msg = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(msg.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn read_head(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if buf.len() > MAX_REQUEST_HEAD {
            return None;
        }
    }
    String::from_utf8(buf).ok()
}

async fn handle_conn(mut stream: TcpStream, port: u16, state: String, tx: tokio::sync::mpsc::Sender<Callback>) {
    let head = match tokio::time::timeout(Duration::from_secs(5), read_head(&mut stream)).await {
        Ok(Some(h)) => h,
        _ => return,
    };
    match parse_callback(&head, port, &state) {
        Callback::Ignore(status) => respond(&mut stream, status, "").await,
        cb @ Callback::Code(_) => {
            respond(&mut stream, 200, &page(true)).await;
            let _ = tx.send(cb).await;
        }
        cb @ Callback::Error(_) => {
            respond(&mut stream, 200, &page(false)).await;
            let _ = tx.send(cb).await;
        }
    }
}

pub struct Loopback {
    listener: TcpListener,
    pub port: u16,
}

impl Loopback {
    pub async fn bind() -> AppResult<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| AppError::internal(format!("could not open the local sign-in listener: {e}")))?;
        let port = listener.local_addr()?.port();
        Ok(Self { listener, port })
    }

    pub fn redirect_uri(&self) -> String {
        format!("http://127.0.0.1:{}/", self.port)
    }

    /// Wait for the redirect. Returns the authorization code.
    /// `access_denied` becomes `oauth_denied`; timeout and cancellation become `oauth_cancelled`.
    pub async fn wait_for_code(self, state: &str, timeout: Duration, mut cancel: oneshot::Receiver<()>) -> AppResult<String> {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Callback>(4);
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                accepted = self.listener.accept() => {
                    if let Ok((stream, _)) = accepted {
                        tokio::spawn(handle_conn(stream, self.port, state.to_string(), tx.clone()));
                    }
                }
                cb = rx.recv() => {
                    return match cb {
                        Some(Callback::Code(c)) => Ok(c),
                        Some(Callback::Error(e)) => Err(callback_error(&e)),
                        _ => Err(AppError::new(ErrorCode::OauthCancelled, "sign-in was cancelled")),
                    };
                }
                _ = &mut cancel => return Err(AppError::new(ErrorCode::OauthCancelled, "sign-in was cancelled")),
                _ = &mut deadline => return Err(AppError::new(ErrorCode::OauthCancelled, "sign-in timed out; try again")),
            }
        }
    }
}

fn callback_error(e: &str) -> AppError {
    match e {
        "access_denied" => AppError::new(ErrorCode::OauthDenied, "access was not granted in the browser"),
        // Short, fixed vocabulary only: never echo arbitrary query text.
        "invalid_scope" | "unauthorized_client" | "server_error" | "temporarily_unavailable" | "invalid_request" | "interaction_required" | "login_required" => {
            AppError::server(format!("the provider refused the sign-in ({e})"))
        }
        _ => AppError::server("the provider refused the sign-in"),
    }
}

// ---------------------------------------------------------------- tokens

pub struct TokenSet {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Duration,
    pub id_token: Option<String>,
}

impl std::fmt::Debug for TokenSet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenSet").field("expires_in", &self.expires_in).finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
struct RawToken {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<serde_json::Value>,
    id_token: Option<String>,
    error: Option<String>,
}

/// Parse a token endpoint response. `refresh` selects how `invalid_grant` is classified: for a refresh it
/// means the sign-in is gone (`auth_failed`, the account needs `reauth_oauth`); for a code exchange it
/// is just a rejected code.
pub fn parse_token_response(status: u16, body: &str, refresh: bool) -> AppResult<TokenSet> {
    let raw: RawToken = serde_json::from_str(body).map_err(|_| AppError::server(format!("the token endpoint answered with an unreadable response (HTTP {status})")))?;
    if let Some(err) = raw.error.as_deref() {
        return Err(match err {
            "invalid_grant" if refresh => AppError::new(ErrorCode::AuthFailed, "the sign-in expired or was revoked; sign in again"),
            "invalid_grant" => AppError::server("the provider rejected the authorization code"),
            "invalid_client" | "unauthorized_client" => AppError::server("the provider rejected this app's client id (check the OAuth client configuration)"),
            other => AppError::server(format!("the token endpoint refused the request ({})", other.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(40).collect::<String>())),
        });
    }
    if !(200..300).contains(&status) {
        return Err(AppError::server(format!("the token endpoint answered HTTP {status}")));
    }
    let access_token = raw.access_token.filter(|t| !t.is_empty()).ok_or_else(|| AppError::server("the token endpoint returned no access token"))?;
    let secs = match raw.expires_in {
        Some(serde_json::Value::Number(n)) => n.as_u64().unwrap_or(3600),
        Some(serde_json::Value::String(s)) => s.parse().unwrap_or(3600),
        _ => 3600,
    };
    Ok(TokenSet {
        access_token,
        refresh_token: raw.refresh_token.filter(|t| !t.is_empty()),
        expires_in: Duration::from_secs(secs.clamp(1, 24 * 3600)),
        id_token: raw.id_token,
    })
}

#[derive(Deserialize)]
struct Claims {
    iss: Option<String>,
    aud: Option<serde_json::Value>,
    exp: Option<i64>,
    nonce: Option<String>,
    email: Option<String>,
    email_verified: Option<serde_json::Value>,
    preferred_username: Option<String>,
}

fn looks_like_address(a: &str) -> bool {
    let Some((l, d)) = a.split_once('@') else { return false };
    !l.is_empty() && d.contains('.') && !d.contains('@') && a.len() <= 254 && !a.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Check the ID token claims and return the signed-in address (lower-cased).
pub fn verify_id_token(id_token: &str, cfg: &ProviderConfig, nonce: &str, now_unix: i64) -> AppResult<String> {
    let bad = |m: &str| AppError::server(format!("the provider returned an invalid identity token ({m})"));
    let mut parts = id_token.split('.');
    let (Some(_), Some(payload), Some(_), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(bad("malformed"));
    };
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).map_err(|_| bad("encoding"))?;
    let c: Claims = serde_json::from_slice(&bytes).map_err(|_| bad("claims"))?;
    if !c.iss.as_deref().is_some_and(|i| cfg.issuer_ok(i)) {
        return Err(bad("issuer"));
    }
    let aud_ok = match &c.aud {
        Some(serde_json::Value::String(s)) => *s == cfg.client_id,
        Some(serde_json::Value::Array(a)) => a.iter().any(|v| v.as_str() == Some(cfg.client_id.as_str())),
        _ => false,
    };
    if !aud_ok {
        return Err(bad("audience"));
    }
    if !c.exp.is_some_and(|e| e > now_unix) {
        return Err(bad("expired"));
    }
    if !c.nonce.as_deref().is_some_and(|n| ct_eq(n, nonce)) {
        return Err(bad("nonce"));
    }
    if cfg.provider == OAuthProvider::Google {
        let verified = match &c.email_verified {
            Some(serde_json::Value::Bool(b)) => *b,
            Some(serde_json::Value::String(s)) => s == "true",
            _ => false,
        };
        if !verified {
            return Err(AppError::server("Google reports that this address is not verified"));
        }
    }
    let email = c
        .email
        .into_iter()
        .chain(if cfg.provider == OAuthProvider::Microsoft { c.preferred_username } else { None })
        .map(|e| e.trim().to_ascii_lowercase())
        .find(|e| looks_like_address(e))
        .ok_or_else(|| bad("no email address"))?;
    Ok(email)
}

/// The SASL XOAUTH2 initial client response.
pub fn xoauth2_string(user: &str, access_token: &str) -> AppResult<String> {
    let clean = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_graphic() || c == ' ');
    if !clean(user) || !clean(access_token) || user.contains('\x01') {
        return Err(AppError::new(ErrorCode::AuthFailed, "the access token has an unexpected format"));
    }
    Ok(format!("user={user}\x01auth=Bearer {access_token}\x01\x01"))
}

/// True when a token with `remaining` lifetime left must be refreshed before use.
pub fn needs_refresh(remaining: Duration) -> bool {
    remaining <= REFRESH_MARGIN
}

fn http_client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("unlisted-mail-desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| AppError::network(format!("http client: {e}")))
}

async fn post_token(http: &reqwest::Client, cfg: &ProviderConfig, form: &[(&str, &str)], refresh: bool) -> AppResult<TokenSet> {
    let mut form: Vec<(&str, &str)> = form.to_vec();
    form.push(("client_id", &cfg.client_id));
    if let Some(s) = &cfg.client_secret {
        form.push(("client_secret", s));
    }
    let resp = http.post(&cfg.token_url).form(&form).send().await.map_err(|e| {
        // reqwest errors can include the URL but never the form body.
        AppError::network(format!("could not reach the sign-in service: {}", e.without_url()))
    })?;
    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(|e| AppError::network(format!("sign-in service response: {}", e.without_url())))?;
    if body.len() > 256 * 1024 {
        return Err(AppError::server("the token endpoint response is too large"));
    }
    parse_token_response(status, &body, refresh)
}

struct Cached {
    token: String,
    expires_at: Instant,
}

/// Per-account access token source: in-memory access token, refresh token in the credential store.
pub struct TokenManager {
    http: reqwest::Client,
    cfg: ProviderConfig,
    secrets: Arc<dyn SecretStore>,
    account_id: String,
    cache: tokio::sync::Mutex<Option<Cached>>,
}

impl TokenManager {
    pub fn new(http: reqwest::Client, cfg: ProviderConfig, secrets: Arc<dyn SecretStore>, account_id: &str) -> Self {
        Self { http, cfg, secrets, account_id: account_id.to_string(), cache: tokio::sync::Mutex::new(None) }
    }

    pub async fn seed(&self, token: &str, expires_in: Duration) {
        *self.cache.lock().await = Some(Cached { token: token.to_string(), expires_at: Instant::now() + expires_in });
    }

    /// A valid access token, refreshed when fewer than 60 s remain.
    pub async fn access_token(&self) -> AppResult<String> {
        let mut cache = self.cache.lock().await;
        if let Some(c) = cache.as_ref() {
            if !needs_refresh(c.expires_at.saturating_duration_since(Instant::now())) {
                return Ok(c.token.clone());
            }
        }
        self.refresh_locked(&mut cache).await
    }

    /// Drop the cached token and refresh now (after the server rejected the access token).
    pub async fn force_refresh(&self) -> AppResult<String> {
        let mut cache = self.cache.lock().await;
        *cache = None;
        self.refresh_locked(&mut cache).await
    }

    async fn refresh_locked(&self, cache: &mut Option<Cached>) -> AppResult<String> {
        let refresh_token = self
            .secrets
            .get(&refresh_key(&self.account_id))?
            .ok_or_else(|| AppError::new(ErrorCode::AuthFailed, "no stored sign-in for this account; sign in again"))?;
        let mut form = vec![("grant_type", "refresh_token"), ("refresh_token", refresh_token.as_str())];
        if self.cfg.provider == OAuthProvider::Microsoft {
            form.push(("scope", &self.cfg.scopes));
        }
        let tokens = post_token(&self.http, &self.cfg, &form, true).await?;
        // Microsoft rotates refresh tokens; keep the newest one.
        if let Some(new) = tokens.refresh_token.as_deref() {
            if new != refresh_token {
                self.secrets.set(&refresh_key(&self.account_id), new)?;
            }
        }
        *cache = Some(Cached { token: tokens.access_token.clone(), expires_at: Instant::now() + tokens.expires_in });
        Ok(tokens.access_token)
    }
}

// ---------------------------------------------------------------- runtime

pub type BrowserOpener = Arc<dyn Fn(&str) -> AppResult<()> + Send + Sync>;

/// The result of a completed browser sign-in.
pub struct SignIn {
    pub email: String,
    pub tokens: TokenSet,
    pub server: ServerConfig,
}

/// Shared OAuth state: provider registry, browser launcher, per-account token managers, the active flow.
pub struct OAuthRuntime {
    pub registry: Registry,
    http: reqwest::Client,
    opener: BrowserOpener,
    managers: Mutex<HashMap<String, Arc<TokenManager>>>,
    active: Mutex<Option<(u64, oneshot::Sender<()>)>>,
    next_flow: AtomicU64,
    timeout: Duration,
}

impl OAuthRuntime {
    pub fn new(registry: Registry, opener: BrowserOpener) -> Arc<Self> {
        Self::with_timeout(registry, opener, FLOW_TIMEOUT)
    }

    pub fn with_timeout(registry: Registry, opener: BrowserOpener, timeout: Duration) -> Arc<Self> {
        Arc::new(Self {
            registry,
            http: http_client().expect("http client"),
            opener,
            managers: Mutex::new(HashMap::new()),
            active: Mutex::new(None),
            next_flow: AtomicU64::new(1),
            timeout,
        })
    }

    /// No client ids, no browser: used where OAuth is not wired (tests of other features).
    pub fn disabled() -> Arc<Self> {
        Self::new(Registry::default(), Arc::new(|_| Err(AppError::new(ErrorCode::OauthUnavailable, "no browser available"))))
    }

    pub fn available(&self, p: OAuthProvider) -> bool {
        self.registry.available(p)
    }

    /// The token manager of an OAuth account (created on first use).
    pub fn manager(&self, account_id: &str, provider: OAuthProvider, email: &str, secrets: Arc<dyn SecretStore>) -> AppResult<Arc<TokenManager>> {
        if let Some(m) = self.managers.lock().unwrap().get(account_id) {
            return Ok(m.clone());
        }
        let cfg = self.registry.get(provider, Some(email)).ok_or_else(unavailable)?;
        let m = Arc::new(TokenManager::new(self.http.clone(), cfg, secrets, account_id));
        self.managers.lock().unwrap().insert(account_id.to_string(), m.clone());
        Ok(m)
    }

    pub fn forget(&self, account_id: &str) {
        self.managers.lock().unwrap().remove(account_id);
    }

    /// The IMAP/SMTP endpoints for an OAuth account.
    pub fn server_config(&self, provider: OAuthProvider, email: &str) -> AppResult<ServerConfig> {
        Ok(self.registry.get(provider, Some(email)).ok_or_else(unavailable)?.server_for(email))
    }

    /// Abort the sign-in in progress (no-op when none).
    pub fn cancel(&self) {
        if let Some((_, tx)) = self.active.lock().unwrap().take() {
            let _ = tx.send(());
        }
    }

    /// Run the browser flow. A second sign-in cancels the first.
    pub async fn sign_in(&self, provider: OAuthProvider, login_hint: Option<&str>) -> AppResult<SignIn> {
        let hint = match login_hint.map(str::trim).filter(|h| !h.is_empty()) {
            Some(h) if looks_like_address(h) => Some(h.to_ascii_lowercase()),
            Some(_) => return Err(AppError::invalid("invalid email address")),
            None => None,
        };
        let cfg = self.registry.get(provider, hint.as_deref()).ok_or_else(unavailable)?;
        let (tx, rx) = oneshot::channel();
        let flow_id = self.next_flow.fetch_add(1, Ordering::SeqCst);
        if let Some((_, old)) = self.active.lock().unwrap().replace((flow_id, tx)) {
            let _ = old.send(());
        }
        let result = self.run_flow(&cfg, hint.as_deref(), rx).await;
        let mut active = self.active.lock().unwrap();
        if active.as_ref().is_some_and(|(id, _)| *id == flow_id) {
            *active = None;
        }
        result
    }

    async fn run_flow(&self, cfg: &ProviderConfig, hint: Option<&str>, cancel: oneshot::Receiver<()>) -> AppResult<SignIn> {
        let listener = Loopback::bind().await?;
        let redirect = listener.redirect_uri();
        let state = random_urlsafe(24);
        let nonce = random_urlsafe(24);
        let pkce = Pkce::generate();
        let url = build_auth_url(cfg, &redirect, &state, &nonce, &pkce.challenge, hint)?;
        (self.opener)(&url)?;
        let code = listener.wait_for_code(&state, self.timeout, cancel).await?;
        let tokens = post_token(
            &self.http,
            cfg,
            &[("grant_type", "authorization_code"), ("code", &code), ("redirect_uri", &redirect), ("code_verifier", &pkce.verifier)],
            false,
        )
        .await?;
        let id_token = tokens.id_token.as_deref().ok_or_else(|| AppError::server("the provider returned no identity token"))?;
        let email = verify_id_token(id_token, cfg, &nonce, chrono::Utc::now().timestamp())?;
        let server = cfg.server_for(&email);
        Ok(SignIn { email, tokens, server })
    }
}

fn unavailable() -> AppError {
    AppError::new(ErrorCode::OauthUnavailable, "this build has no sign-in configured for this provider")
}

/// Base64 helper kept here so the IMAP authenticator and tests agree on the wire encoding.
pub fn xoauth2_base64(user: &str, token: &str) -> AppResult<String> {
    Ok(STANDARD.encode(xoauth2_string(user, token)?))
}

#[cfg(test)]
#[path = "oauth_tests.rs"]
mod tests;
