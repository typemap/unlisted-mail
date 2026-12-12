//! HTTPS client for the unlisted mail API (docs/API_MAIL.md, `apps/worker/src/routes/{auth,jmap}.ts`).
//!
//! Auth is the API's session cookie `__Host-pm_session`, handled by hand (no cookie jar): the value is
//! kept in memory and in the credential store, never the password. Every request carries the CSRF
//! headers the API demands (`Origin`, `X-Requested-With`). Redirects are never followed, so the cookie
//! cannot leak to another host.

use crate::error::{AppError, AppResult, ErrorCode};
use crate::secrets::{account_key, SecretStore};
use reqwest::header::{ACCEPT, CONTENT_TYPE, COOKIE, ORIGIN, RETRY_AFTER, SET_COOKIE};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const DEFAULT_BASE: &str = "https://unlistd.xyz/mail/api/v1";
pub const DEFAULT_ORIGIN: &str = "https://unlistd.xyz";
pub const SESSION_COOKIE: &str = "__Host-pm_session";
pub const CSRF_HEADER: &str = "X-Requested-With";
pub const CSRF_HEADER_VALUE: &str = "private-mail";
pub const CAP_CORE: &str = "urn:ietf:params:jmap:core";
pub const CAP_MAIL: &str = "urn:ietf:params:jmap:mail";
pub const CAP_SUBMISSION: &str = "urn:ietf:params:jmap:submission";
/// Gateway cap on method calls per request.
pub const MAX_CALLS_PER_REQUEST: usize = 16;
/// Upper bound for a downloaded blob (the gateway's upload limit is 25 MiB; messages can carry more parts).
pub const MAX_DOWNLOAD_BYTES: usize = 60 * 1024 * 1024;
pub const MAX_UPLOAD_BYTES: usize = 25 * 1024 * 1024;

/// Where the API lives. Production builds always use the constants; debug/test builds may override the
/// base URL (and the `Origin` the API's CSRF rule expects) through `UNLISTED_API_BASE` /
/// `UNLISTED_API_ORIGIN` for local testing.
#[derive(Debug, Clone)]
pub struct ApiConfig {
    pub base: String,
    pub origin: String,
}

impl ApiConfig {
    pub fn production() -> Self {
        Self { base: DEFAULT_BASE.into(), origin: DEFAULT_ORIGIN.into() }
    }

    /// The configuration for this build: the constants in release builds, the env override in debug builds.
    pub fn from_env() -> Self {
        #[cfg(debug_assertions)]
        {
            if let Ok(base) = std::env::var("UNLISTED_API_BASE") {
                let origin = std::env::var("UNLISTED_API_ORIGIN").unwrap_or_else(|_| DEFAULT_ORIGIN.into());
                match Self::custom(&base, &origin) {
                    Ok(c) => {
                        tracing::warn!("unlisted API base overridden for local testing");
                        return c;
                    }
                    Err(e) => tracing::error!("ignoring UNLISTED_API_BASE: {}", e.message),
                }
            }
        }
        Self::production()
    }

    /// A non-default endpoint. Plain http is accepted only for loopback hosts.
    pub fn custom(base: &str, origin: &str) -> AppResult<Self> {
        let u = url::Url::parse(base).map_err(|_| AppError::invalid("invalid API base URL"))?;
        let loopback = matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        match u.scheme() {
            "https" => {}
            "http" if loopback => {}
            _ => return Err(AppError::invalid("the API base must be https (http only for loopback)")),
        }
        if u.query().is_some() || u.fragment().is_some() || !u.username().is_empty() {
            return Err(AppError::invalid("invalid API base URL"));
        }
        Ok(Self { base: base.trim_end_matches('/').to_string(), origin: origin.trim_end_matches('/').to_string() })
    }
}

/// Parsed `{ error: { code, message } }` / problem+json body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    pub code: String,
    pub message: String,
}

/// Same precedence as the web client (`readProblem`): problem+json `type` tail, `detail`, the Worker's own
/// `code`, then the `{ error: { code, message } }` envelope.
pub fn parse_problem(status: u16, body: &[u8]) -> Problem {
    let mut code = format!("http_{status}");
    let mut message = format!("Request failed ({status})");
    if let Ok(Value::Object(b)) = serde_json::from_slice::<Value>(body) {
        if let Some(t) = b.get("type").and_then(Value::as_str) {
            if let Some(tail) = t.rsplit([':', '/']).next().filter(|s| !s.is_empty()) {
                code = tail.to_string();
            }
        }
        if let Some(d) = b.get("detail").and_then(Value::as_str) {
            message = d.to_string();
        }
        if let Some(c) = b.get("code").and_then(Value::as_str) {
            code = c.to_string();
        }
        if let Some(Value::Object(e)) = b.get("error") {
            if let Some(c) = e.get("code").and_then(Value::as_str) {
                code = c.to_string();
            }
            if let Some(m) = e.get("message").and_then(Value::as_str) {
                message = m.to_string();
            }
        }
    }
    // Messages are shown to the user: keep them short and free of control characters.
    let message: String = message.chars().filter(|c| !c.is_control()).take(300).collect();
    Problem { code, message }
}

pub fn parse_retry_after(v: Option<&str>) -> Option<u32> {
    let v = v?.trim();
    if v.is_empty() || !v.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    v.parse().ok()
}

fn wait_text(seconds: u32) -> String {
    if seconds < 90 {
        format!("{} second{}", seconds.max(1), if seconds == 1 { "" } else { "s" })
    } else if seconds < 5400 {
        format!("about {} minutes", (seconds as f64 / 60.0).round() as u32)
    } else {
        let h = (seconds as f64 / 3600.0).round() as u32;
        format!("about {h} hour{}", if h == 1 { "" } else { "s" })
    }
}

/// Map a failed (non-2xx) API answer to the app error. `login` answers 401 differently (see `ApiClient::login`).
pub fn map_status(status: u16, retry_after: Option<u32>, body: &[u8]) -> AppError {
    let p = parse_problem(status, body);
    match status {
        401 => AppError::new(ErrorCode::AuthFailed, "Your session has ended. Sign in again."),
        429 => {
            let mut m = p.message.clone();
            if let Some(s) = retry_after {
                m = format!("{m} Try again in {}.", wait_text(s));
            }
            AppError::new(ErrorCode::Server, format!("{}: {m}", p.code))
        }
        413 => AppError::invalid("The file is larger than the 25 MiB limit"),
        404 => AppError::not_found(p.message),
        400..=499 => AppError::server(format!("{}: {}", p.code, p.message)),
        _ => AppError::server(format!("The mail server answered {status}: {}", p.message)),
    }
}

/// Value of the session cookie in a list of `Set-Cookie` header values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CookieUpdate {
    Set(String),
    Clear,
}

pub fn cookie_update<'a>(set_cookie_headers: impl IntoIterator<Item = &'a str>) -> Option<CookieUpdate> {
    let mut out = None;
    for h in set_cookie_headers {
        let first = h.split(';').next().unwrap_or("");
        let Some((name, value)) = first.split_once('=') else { continue };
        if name.trim() != SESSION_COOKIE {
            continue;
        }
        let value = value.trim();
        let expired = h.to_ascii_lowercase().contains("max-age=0");
        out = Some(if value.is_empty() || expired { CookieUpdate::Clear } else { CookieUpdate::Set(value.to_string()) });
    }
    out
}

/// A cookie value from the API is an opaque token; refuse anything that could break a header.
fn valid_token(v: &str) -> bool {
    !v.is_empty() && v.len() <= 512 && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~' | '+' | '/' | '='))
}

/// File name segment for `/jmap/download/:mailboxId/:blobId/:name`.
pub fn download_name(name: &str) -> String {
    let cleaned: String = name.chars().map(|c| if c.is_control() || c == '/' || c == '\\' { '_' } else { c }).collect();
    let cleaned: String = cleaned.chars().take(200).collect();
    if cleaned.trim().is_empty() || cleaned.chars().all(|c| c == '.') {
        "download".into()
    } else {
        cleaned
    }
}

fn map_reqwest(e: reqwest::Error) -> AppError {
    let e = e.without_url();
    if e.is_timeout() {
        return AppError::network("the mail server did not answer in time");
    }
    let mut chain = String::new();
    let mut src: Option<&(dyn std::error::Error + 'static)> = Some(&e);
    while let Some(s) = src {
        chain.push_str(&s.to_string().to_ascii_lowercase());
        chain.push(' ');
        src = s.source();
    }
    if chain.contains("certificate") || chain.contains("handshake") || chain.contains("invalid peer") || chain.contains("tls") {
        return AppError::new(ErrorCode::Tls, "could not establish a secure connection to the mail server");
    }
    if e.is_connect() || e.is_request() || e.is_body() {
        return AppError::network("could not reach the mail server");
    }
    AppError::network(format!("network error: {e}"))
}

#[derive(Debug, Clone)]
pub struct UploadResult {
    pub blob_id: String,
    pub size: u64,
}

/// Method responses of one JMAP request, by call id.
#[derive(Debug, Default)]
pub struct Responses {
    /// All responses per call id, in order. One call can answer more than once: `EmailSubmission/set` with
    /// `onSuccessUpdateEmail` is followed by an implicit `Email/set` carrying the same call id (RFC 8621 §7.5).
    map: HashMap<String, Vec<(String, Value)>>,
}

impl Responses {
    pub fn parse(body: &Value) -> AppResult<Self> {
        let arr = body
            .get("methodResponses")
            .and_then(Value::as_array)
            .ok_or_else(|| AppError::server("unexpected answer from the mail server"))?;
        let mut map = HashMap::new();
        for r in arr {
            let (Some(name), Some(args), Some(id)) = (
                r.get(0).and_then(Value::as_str),
                r.get(1),
                r.get(2).and_then(Value::as_str),
            ) else {
                continue;
            };
            map.entry(id.to_string()).or_insert_with(Vec::new).push((name.to_string(), args.clone()));
        }
        Ok(Self { map })
    }

    /// Arguments of a successful response. A JMAP `error` response becomes a `server` error.
    pub fn get(&self, call_id: &str, expected: &str) -> AppResult<&Value> {
        let all = self.map.get(call_id).ok_or_else(|| AppError::server(format!("missing answer for {call_id}")))?;
        if let Some((_, args)) = all.iter().find(|(name, _)| name == expected) {
            return Ok(args);
        }
        if let Some((_, args)) = all.iter().find(|(name, _)| name == "error") {
            return Err(method_error(args));
        }
        let got = all.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(", ");
        Err(AppError::server(format!("expected {expected}, got {got}")))
    }

    /// The JMAP error type of a response, if it is an `error`.
    pub fn error_type(&self, call_id: &str) -> Option<String> {
        let (_, args) = self.map.get(call_id)?.iter().find(|(name, _)| name == "error")?;
        Some(args.get("type").and_then(Value::as_str).unwrap_or("serverFail").to_string())
    }

    pub fn has(&self, call_id: &str) -> bool {
        self.map.contains_key(call_id)
    }
}

pub fn method_error(args: &Value) -> AppError {
    let ty = args.get("type").and_then(Value::as_str).unwrap_or("serverFail");
    let desc = args.get("description").and_then(Value::as_str).unwrap_or("");
    let desc: String = desc.chars().filter(|c| !c.is_control()).take(200).collect();
    AppError::server(if desc.is_empty() { format!("the mail server refused the request ({ty})") } else { format!("{ty}: {desc}") })
}

/// Human text for a per-object SetError (`notCreated` / `notUpdated` / `notDestroyed`), as the web client words them.
pub fn set_error_message(err: &Value) -> String {
    let ty = err.get("type").and_then(Value::as_str).unwrap_or("serverFail");
    match ty {
        "forbiddenFrom" => "This address is not authorized as a sender; the message was not sent.".into(),
        "invalidProperties" => "The server did not accept the message (invalid properties).".into(),
        _ => {
            let d = err.get("description").and_then(Value::as_str).unwrap_or("");
            let d: String = d.chars().filter(|c| !c.is_control()).take(200).collect();
            if d.is_empty() {
                format!("the mail server did not accept the request ({ty})")
            } else {
                format!("{ty}: {d}")
            }
        }
    }
}

pub struct ApiClient {
    http: reqwest::Client,
    sse: reqwest::Client,
    cfg: ApiConfig,
    cookie: Mutex<Option<String>>,
    persist: Mutex<Option<(Arc<dyn SecretStore>, String)>>,
}

impl ApiClient {
    pub fn new(cfg: ApiConfig) -> AppResult<Arc<Self>> {
        let https_only = cfg.base.starts_with("https://");
        let ua = format!("unlisted-mail-desktop/{}", env!("CARGO_PKG_VERSION"));
        let build = |timeout: Option<Duration>| -> AppResult<reqwest::Client> {
            let mut b = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .https_only(https_only)
                .connect_timeout(Duration::from_secs(15))
                .user_agent(ua.clone());
            if let Some(t) = timeout {
                b = b.timeout(t);
            }
            b.build().map_err(|e| AppError::network(format!("http client: {e}")))
        };
        Ok(Arc::new(Self {
            http: build(Some(Duration::from_secs(60)))?,
            sse: build(None)?,
            cfg,
            cookie: Mutex::new(None),
            persist: Mutex::new(None),
        }))
    }

    /// Keep the session cookie in the credential store under this account's key from now on.
    pub fn persist_to(&self, secrets: Arc<dyn SecretStore>, account_id: &str) {
        *self.persist.lock().unwrap() = Some((secrets, account_key(account_id)));
    }

    /// Load a previously stored session cookie (also starts persisting to the same place).
    pub fn load_cookie(&self, secrets: Arc<dyn SecretStore>, account_id: &str) -> AppResult<()> {
        let key = account_key(account_id);
        let stored = secrets.get(&key)?.filter(|v| valid_token(v));
        *self.cookie.lock().unwrap() = stored;
        *self.persist.lock().unwrap() = Some((secrets, key));
        Ok(())
    }

    pub fn has_cookie(&self) -> bool {
        self.cookie.lock().unwrap().is_some()
    }

    pub fn cookie_value(&self) -> Option<String> {
        self.cookie.lock().unwrap().clone()
    }

    fn store_cookie(&self, update: CookieUpdate) {
        let new = match update {
            CookieUpdate::Set(v) if valid_token(&v) => Some(v),
            CookieUpdate::Set(_) => return,
            CookieUpdate::Clear => None,
        };
        {
            let mut cur = self.cookie.lock().unwrap();
            if *cur == new {
                return;
            }
            *cur = new.clone();
        }
        if let Some((secrets, key)) = self.persist.lock().unwrap().clone() {
            let res = match &new {
                Some(v) => secrets.set(&key, v),
                None => secrets.delete(&key),
            };
            if let Err(e) = res {
                tracing::warn!("could not persist the session: {}", e.message);
            }
        }
    }

    fn builder(&self, client: &reqwest::Client, method: reqwest::Method, url: &str) -> reqwest::RequestBuilder {
        let mut b = client
            .request(method, url)
            .header(ORIGIN, &self.cfg.origin)
            .header(CSRF_HEADER, CSRF_HEADER_VALUE)
            .header(ACCEPT, "application/json");
        if let Some(c) = self.cookie.lock().unwrap().as_ref() {
            b = b.header(COOKIE, format!("{SESSION_COOKIE}={c}"));
        }
        b
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.cfg.base, path)
    }

    fn absorb_cookies(&self, resp: &reqwest::Response) {
        let values: Vec<String> = resp.headers().get_all(SET_COOKIE).iter().filter_map(|v| v.to_str().ok()).map(str::to_string).collect();
        if let Some(u) = cookie_update(values.iter().map(String::as_str)) {
            self.store_cookie(u);
        }
    }

    async fn execute(&self, b: reqwest::RequestBuilder) -> AppResult<reqwest::Response> {
        let resp = b.send().await.map_err(map_reqwest)?;
        self.absorb_cookies(&resp);
        Ok(resp)
    }

    /// Like `execute`, but a non-2xx answer becomes an `AppError` (a 401 also drops the stale cookie).
    async fn execute_ok(&self, b: reqwest::RequestBuilder) -> AppResult<reqwest::Response> {
        let resp = self.execute(b).await?;
        let status = resp.status();
        if status.is_success() {
            return Ok(resp);
        }
        let retry = parse_retry_after(resp.headers().get(RETRY_AFTER).and_then(|v| v.to_str().ok()));
        let body = resp.bytes().await.unwrap_or_default();
        Err(map_status(status.as_u16(), retry, &body[..body.len().min(64 * 1024)]))
    }

    // ---------------- auth ----------------

    /// `POST /auth/login`. On success the session cookie is kept (and persisted when persistence is set up).
    /// `second` is the 6-digit TOTP code or a recovery code.
    pub async fn login(&self, email: &str, password: &str, second: Option<&str>) -> AppResult<()> {
        let mut body = json!({
            "login": email,
            "password": password,
            "deviceLabel": "unlisted Mail (desktop)",
        });
        if let Some(code) = second.map(str::trim).filter(|c| !c.is_empty()) {
            if code.len() == 6 && code.chars().all(|c| c.is_ascii_digit()) {
                body["totp"] = json!(code);
            } else {
                body["recoveryCode"] = json!(code);
            }
        }
        // The password is used for this one request only.
        let req = self.builder(&self.http, reqwest::Method::POST, &self.url("/auth/login")).header(CONTENT_TYPE, "application/json").body(body.to_string());
        drop(body);
        let resp = self.execute(req).await?;
        let status = resp.status().as_u16();
        let retry = parse_retry_after(resp.headers().get(RETRY_AFTER).and_then(|v| v.to_str().ok()));
        let bytes = resp.bytes().await.unwrap_or_default();
        let bytes = &bytes[..bytes.len().min(64 * 1024)];
        match status {
            200..=299 => {
                if !self.has_cookie() {
                    return Err(AppError::server("the mail server did not start a session"));
                }
                Ok(())
            }
            401 => {
                let p = parse_problem(status, bytes);
                Err(match p.code.as_str() {
                    "second_factor_required" => AppError::new(ErrorCode::TotpRequired, "A two-factor code is required to sign in."),
                    _ if second.is_some() => AppError::new(ErrorCode::TotpInvalid, "The verification code was not accepted."),
                    _ => AppError::new(ErrorCode::AuthFailed, "Wrong email or password."),
                })
            }
            429 => {
                let wait = retry.map(|s| format!(" Try again in {}.", wait_text(s))).unwrap_or_default();
                Err(AppError::new(ErrorCode::RateLimited, format!("Too many sign-in attempts.{wait}")).with_retry_after(retry))
            }
            _ => Err(map_status(status, retry, bytes)),
        }
    }

    /// `POST /auth/logout`, best effort (the local session is dropped either way).
    pub async fn logout(&self) {
        if !self.has_cookie() {
            return;
        }
        let req = self.builder(&self.http, reqwest::Method::POST, &self.url("/auth/logout"));
        if let Err(e) = self.execute(req).await {
            tracing::info!("logout request failed: {}", e.message);
        }
        self.store_cookie(CookieUpdate::Clear);
    }

    pub fn forget_session(&self) {
        self.store_cookie(CookieUpdate::Clear);
    }

    // ---------------- JMAP ----------------

    /// `GET /jmap/session`.
    pub async fn session(&self) -> AppResult<Value> {
        let resp = self.execute_ok(self.builder(&self.http, reqwest::Method::GET, &self.url("/jmap/session"))).await?;
        resp.json::<Value>().await.map_err(|_| AppError::server("unexpected answer from the mail server"))
    }

    /// `POST /jmap` with the three standard capabilities.
    pub async fn jmap(&self, calls: Vec<Value>) -> AppResult<Responses> {
        if calls.len() > MAX_CALLS_PER_REQUEST {
            return Err(AppError::internal("too many JMAP calls in one request"));
        }
        let body = json!({ "using": [CAP_CORE, CAP_MAIL, CAP_SUBMISSION], "methodCalls": calls });
        let req = self
            .builder(&self.http, reqwest::Method::POST, &self.url("/jmap"))
            .header(CONTENT_TYPE, "application/json")
            .body(serde_json::to_vec(&body)?);
        let resp = self.execute_ok(req).await?;
        let v: Value = resp.json().await.map_err(|_| AppError::server("unexpected answer from the mail server"))?;
        Responses::parse(&v)
    }

    /// `POST /jmap/upload/:accountId` (raw body, 25 MiB max).
    pub async fn upload(&self, account_id: &str, data: Vec<u8>, media_type: &str) -> AppResult<UploadResult> {
        if data.is_empty() {
            return Err(AppError::invalid("cannot upload an empty file"));
        }
        if data.len() > MAX_UPLOAD_BYTES {
            return Err(AppError::invalid("The file is larger than the 25 MiB limit"));
        }
        let mut u = url::Url::parse(&self.cfg.base).map_err(|_| AppError::internal("bad API base"))?;
        u.path_segments_mut().map_err(|_| AppError::internal("bad API base"))?.pop_if_empty().extend(["jmap", "upload", account_id]);
        let req = self
            .builder(&self.http, reqwest::Method::POST, u.as_str())
            .timeout(Duration::from_secs(300))
            .header(CONTENT_TYPE, media_type)
            .body(data);
        let resp = self.execute_ok(req).await?;
        let v: Value = resp.json().await.map_err(|_| AppError::server("unexpected upload answer"))?;
        let blob_id = v.get("blobId").and_then(Value::as_str).ok_or_else(|| AppError::server("unexpected upload answer"))?;
        Ok(UploadResult { blob_id: blob_id.to_string(), size: v.get("size").and_then(Value::as_u64).unwrap_or(0) })
    }

    /// `GET /jmap/download/:accountId/:blobId/:name`.
    pub async fn download(&self, account_id: &str, blob_id: &str, name: &str) -> AppResult<Vec<u8>> {
        let mut u = url::Url::parse(&self.cfg.base).map_err(|_| AppError::internal("bad API base"))?;
        u.path_segments_mut()
            .map_err(|_| AppError::internal("bad API base"))?
            .pop_if_empty()
            .extend(["jmap", "download", account_id, blob_id, &download_name(name)]);
        let req = self.builder(&self.http, reqwest::Method::GET, u.as_str()).timeout(Duration::from_secs(300));
        let resp = self.execute_ok(req).await?;
        if resp.content_length().is_some_and(|l| l as usize > MAX_DOWNLOAD_BYTES) {
            return Err(AppError::invalid("the attachment is too large to download"));
        }
        let bytes = resp.bytes().await.map_err(map_reqwest)?;
        if bytes.len() > MAX_DOWNLOAD_BYTES {
            return Err(AppError::invalid("the attachment is too large to download"));
        }
        Ok(bytes.to_vec())
    }

    /// `GET /jmap/events?mailboxIds=<id>` (SSE). The caller reads the body incrementally.
    pub async fn events(&self, account_id: &str) -> AppResult<reqwest::Response> {
        let mut u = url::Url::parse(&self.url("/jmap/events")).map_err(|_| AppError::internal("bad API base"))?;
        u.query_pairs_mut().append_pair("mailboxIds", account_id);
        let req = self.builder(&self.sse, reqwest::Method::GET, u.as_str()).header(ACCEPT, "text/event-stream");
        self.execute_ok(req).await
    }
}

/// Which JMAP account (mailbox id) belongs to `email`: the one named like it, else the primary mail account.
pub fn pick_jmap_account(session: &Value, email: &str) -> AppResult<String> {
    let accounts = session.get("accounts").and_then(Value::as_object).ok_or_else(|| AppError::server("the mail server returned no mailbox"))?;
    for (id, a) in accounts {
        if a.get("name").and_then(Value::as_str).is_some_and(|n| n.eq_ignore_ascii_case(email)) {
            return Ok(id.clone());
        }
    }
    if let Some(p) = session.get("primaryAccounts").and_then(|p| p.get(CAP_MAIL)).and_then(Value::as_str) {
        if accounts.contains_key(p) {
            return Ok(p.to_string());
        }
    }
    accounts.keys().min().cloned().ok_or_else(|| AppError::server("this account has no mailbox yet"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn problem_bodies_follow_the_web_client() {
        let p = parse_problem(429, br#"{"error":{"code":"send_budget_exceeded","message":"Daily limit"}}"#);
        assert_eq!(p, Problem { code: "send_budget_exceeded".into(), message: "Daily limit".into() });
        let p = parse_problem(400, br#"{"type":"urn:ietf:params:jmap:error:limit","status":400,"detail":"Too big","code":"too_many_recipients"}"#);
        assert_eq!((p.code.as_str(), p.message.as_str()), ("too_many_recipients", "Too big"));
        let p = parse_problem(400, br#"{"type":"urn:ietf:params:jmap:error:notRequest","detail":"x"}"#);
        assert_eq!(p.code, "notRequest");
        let p = parse_problem(502, b"<html>");
        assert_eq!((p.code.as_str(), p.message.as_str()), ("http_502", "Request failed (502)"));
        let p = parse_problem(400, br#"{"error":{"code":"x","message":"a\u0007b"}}"#);
        assert_eq!(p.message, "ab", "control characters are stripped");
    }

    #[test]
    fn status_mapping() {
        assert_eq!(map_status(401, None, b"{}").code, ErrorCode::AuthFailed);
        let e = map_status(429, Some(120), br#"{"error":{"code":"send_budget_exceeded","message":"Daily sending limit reached."}}"#);
        assert_eq!(e.code, ErrorCode::Server);
        assert!(e.message.contains("Daily sending limit reached.") && e.message.contains("2 minutes"), "{}", e.message);
        assert_eq!(e.retry_after_seconds, None, "only rate_limited carries retryAfterSeconds");
        assert_eq!(map_status(413, None, b"").code, ErrorCode::InvalidInput);
        assert_eq!(map_status(503, None, b"nope").code, ErrorCode::Server);
        let e = map_status(400, None, br#"{"error":{"code":"new_account_recipient_limit","message":"Too many recipients for a new account"}}"#);
        assert!(e.message.contains("Too many recipients for a new account"));
    }

    #[test]
    fn retry_after_only_accepts_digits() {
        assert_eq!(parse_retry_after(Some("30")), Some(30));
        assert_eq!(parse_retry_after(Some("Wed, 21 Oct")), None);
        assert_eq!(parse_retry_after(Some("")), None);
        assert_eq!(parse_retry_after(None), None);
    }

    #[test]
    fn session_cookie_parsing() {
        let h = ["__Host-pm_session=abc123; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=86400"];
        assert_eq!(cookie_update(h), Some(CookieUpdate::Set("abc123".into())));
        let c = ["__Host-pm_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT"];
        assert_eq!(cookie_update(c), Some(CookieUpdate::Clear));
        assert_eq!(cookie_update(["other=1; Path=/"]), None);
        assert!(!valid_token("a b"));
        assert!(!valid_token("a\r\nb"));
        assert!(valid_token("abc-DEF_123.~"));
    }

    #[test]
    fn download_names_are_safe_path_segments() {
        assert_eq!(download_name("a/b\\c.txt"), "a_b_c.txt");
        assert_eq!(download_name(".."), "download");
        assert_eq!(download_name("   "), "download");
        assert_eq!(download_name("ok.pdf"), "ok.pdf");
    }

    #[test]
    fn api_base_rules() {
        assert!(ApiConfig::custom("https://example.org/api/v1", "https://example.org").is_ok());
        assert!(ApiConfig::custom("http://127.0.0.1:8787/api/v1", "http://localhost:5173").is_ok());
        assert!(ApiConfig::custom("http://example.org/api/v1", "x").is_err(), "plain http only for loopback");
        assert!(ApiConfig::custom("https://u:p@example.org", "x").is_err());
        assert_eq!(ApiConfig::production().base, "https://unlistd.xyz/mail/api/v1");
        assert_eq!(ApiConfig::custom("https://e.org/api/v1/", "https://e.org/").unwrap().base, "https://e.org/api/v1");
    }

    #[test]
    fn jmap_account_selection() {
        let s: Value = serde_json::from_str(
            r#"{"accounts":{"b-uuid":{"name":"b@unlistd.xyz"},"a-uuid":{"name":"a@unlistd.xyz"}},"primaryAccounts":{"urn:ietf:params:jmap:mail":"a-uuid"}}"#,
        )
        .unwrap();
        assert_eq!(pick_jmap_account(&s, "B@unlistd.xyz").unwrap(), "b-uuid");
        assert_eq!(pick_jmap_account(&s, "other@unlistd.xyz").unwrap(), "a-uuid", "falls back to the primary account");
        assert!(pick_jmap_account(&serde_json::json!({"accounts":{}}), "a@b.c").is_err());
    }

    #[test]
    fn responses_surface_method_errors() {
        let v: Value = serde_json::from_str(
            r#"{"methodResponses":[["Email/get",{"list":[]},"a"],["error",{"type":"invalidArguments","description":"nope"},"b"]]}"#,
        )
        .unwrap();
        let r = Responses::parse(&v).unwrap();
        assert!(r.get("a", "Email/get").is_ok());
        assert!(r.get("a", "Email/query").is_err());
        let e = r.get("b", "Email/get").unwrap_err();
        assert_eq!(e.code, ErrorCode::Server);
        assert!(e.message.contains("invalidArguments"));
        assert_eq!(r.error_type("b").as_deref(), Some("invalidArguments"));
        assert!(r.get("zz", "Email/get").is_err());
    }

    #[test]
    fn submission_with_implicit_email_set_keeps_both_answers() {
        // What the real server sends for EmailSubmission/set + onSuccessUpdateEmail: the implicit Email/set reuses the
        // submission call id and comes after it.
        let v: Value = serde_json::from_str(
            r#"{"methodResponses":[["Email/set",{"created":{"d":{"id":"e1"}}},"send-e"],["EmailSubmission/set",{"created":{"s":{"id":"sub1"}}},"send-s"],["Email/set",{"updated":{"e1":null}},"send-s"]]}"#,
        )
        .unwrap();
        let r = Responses::parse(&v).unwrap();
        assert!(r.get("send-s", "EmailSubmission/set").unwrap()["created"]["s"]["id"] == "sub1");
        assert!(r.get("send-s", "Email/set").is_ok());
        assert!(r.get("send-e", "Email/set").is_ok());
        assert!(r.error_type("send-s").is_none());
    }
}
