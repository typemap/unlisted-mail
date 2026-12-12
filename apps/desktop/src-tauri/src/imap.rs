//! IMAP connectivity and low-level helpers (connect, folder listing/roles, UTF-7, flag/move ops).

use crate::error::{AppError, AppResult, ErrorCode};
use crate::tls;
use crate::types::{Role, Security, ServerConfig};
use async_imap::error::Error as ImapError;
use async_imap::imap_proto::NameAttribute;
use async_imap::types::Uid;
use async_imap::{Client, Session};
use futures::TryStreamExt;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

pub type ImapSession = Session<TlsStream<TcpStream>>;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const IO_TIMEOUT: Duration = Duration::from_secs(60);

pub async fn within<T>(d: Duration, what: &str, f: impl std::future::Future<Output = AppResult<T>>) -> AppResult<T> {
    match tokio::time::timeout(d, f).await {
        Ok(r) => r,
        Err(_) => Err(AppError::network(format!("{what} timed out"))),
    }
}

/// Run an IMAP future with the default I/O timeout.
pub async fn io<T>(what: &str, f: impl std::future::Future<Output = Result<T, ImapError>>) -> AppResult<T> {
    within(IO_TIMEOUT, what, async { f.await.map_err(AppError::from) }).await
}

async fn tcp_connect(host: &str, port: u16) -> AppResult<TcpStream> {
    if host.trim().is_empty() {
        return Err(AppError::invalid("mail server host is empty"));
    }
    let tcp = within(CONNECT_TIMEOUT, "connecting", async {
        TcpStream::connect((host, port)).await.map_err(AppError::from)
    })
    .await?;
    let _ = tcp.set_nodelay(true);
    Ok(tcp)
}

type RawClient = Client<TlsStream<TcpStream>>;

/// SASL XOAUTH2 for `AUTHENTICATE`: the initial response, then an empty reply to the server's error
/// challenge (so the server finishes with a tagged NO instead of waiting).
pub struct XOAuth2 {
    initial: Option<String>,
}

impl XOAuth2 {
    pub fn new(user: &str, access_token: &str) -> AppResult<Self> {
        Ok(Self { initial: Some(crate::oauth::xoauth2_string(user, access_token)?) })
    }
}

impl async_imap::Authenticator for XOAuth2 {
    type Response = String;
    fn process(&mut self, _challenge: &[u8]) -> Self::Response {
        self.initial.take().unwrap_or_default()
    }
}

/// Connect with OAuth (`AUTHENTICATE XOAUTH2`). If the server rejects the access token, refresh once and
/// retry; a failed refresh or a second rejection is `auth_failed`.
pub async fn connect_oauth(cfg: &ServerConfig, user: &str, tokens: &crate::oauth::TokenManager) -> AppResult<ImapSession> {
    let mut token = tokens.access_token().await?;
    for attempt in 0..2 {
        let client = open_client(cfg).await?;
        let auth = XOAuth2::new(user, &token)?;
        match tokio::time::timeout(IO_TIMEOUT, client.authenticate("XOAUTH2", auth)).await {
            Err(_) => return Err(AppError::network("login timed out")),
            Ok(Ok(session)) => return Ok(session),
            Ok(Err((ImapError::No(_) | ImapError::Bad(_), _))) if attempt == 0 => {
                token = tokens.force_refresh().await?;
            }
            Ok(Err((ImapError::No(_) | ImapError::Bad(_), _))) => {
                return Err(AppError::new(ErrorCode::AuthFailed, "the server rejected the sign-in; sign in again"));
            }
            Ok(Err((e, _))) => return Err(e.into()),
        }
    }
    Err(AppError::new(ErrorCode::AuthFailed, "the server rejected the sign-in; sign in again"))
}

async fn open_client(cfg: &ServerConfig) -> AppResult<RawClient> {
    let tcp = tcp_connect(&cfg.imap_host, cfg.imap_port).await?;
    let client = match cfg.imap_security {
        Security::Tls => {
            let tls = tls::upgrade(tcp, &cfg.imap_host).await?;
            let mut c = Client::new(tls);
            within(IO_TIMEOUT, "server greeting", async {
                c.read_response().await?.ok_or_else(|| AppError::network("server closed the connection"))?;
                Ok(())
            })
            .await?;
            c
        }
        Security::Starttls => {
            let mut plain = Client::new(tcp);
            within(IO_TIMEOUT, "server greeting", async {
                plain.read_response().await?.ok_or_else(|| AppError::network("server closed the connection"))?;
                Ok(())
            })
            .await?;
            io("STARTTLS", plain.run_command_and_check_ok("STARTTLS", None)).await?;
            let tls = tls::upgrade(plain.into_inner(), &cfg.imap_host).await?;
            Client::new(tls)
        }
    };
    Ok(client)
}

/// Connect and authenticate. The password is only held for the duration of the call.
pub async fn connect(cfg: &ServerConfig, password: &str) -> AppResult<ImapSession> {
    let client = open_client(cfg).await?;
    let login = tokio::time::timeout(IO_TIMEOUT, client.login(&cfg.username, password)).await;
    match login {
        Err(_) => Err(AppError::network("login timed out")),
        Ok(Ok(session)) => Ok(session),
        Ok(Err((ImapError::No(_), _))) => {
            Err(AppError::new(ErrorCode::AuthFailed, "the server rejected the username or password"))
        }
        Ok(Err((e, _))) => Err(e.into()),
    }
}

// ---------------- folders ----------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteFolder {
    pub path: String,
    pub name: String,
    pub role: Option<Role>,
}

/// Decode IMAP modified UTF-7 (RFC 3501 5.1.3) for display. Invalid input is returned unchanged.
pub fn decode_utf7(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '&' {
            out.push(c);
            continue;
        }
        let mut enc = String::new();
        let mut closed = false;
        for d in chars.by_ref() {
            if d == '-' {
                closed = true;
                break;
            }
            enc.push(d);
        }
        if !closed {
            return s.to_string();
        }
        if enc.is_empty() {
            out.push('&');
            continue;
        }
        use base64::Engine;
        let b64 = enc.replace(',', "/");
        let Ok(bytes) = base64::engine::general_purpose::STANDARD_NO_PAD.decode(b64.trim_end_matches('=')) else {
            return s.to_string();
        };
        let units: Vec<u16> = bytes.chunks_exact(2).map(|p| u16::from_be_bytes([p[0], p[1]])).collect();
        match String::from_utf16(&units) {
            Ok(t) => out.push_str(&t),
            Err(_) => return s.to_string(),
        }
    }
    out
}

pub fn detect_role(path: &str, attrs: &[NameAttribute<'_>]) -> Option<Role> {
    for a in attrs {
        match a {
            NameAttribute::Sent => return Some(Role::Sent),
            NameAttribute::Drafts => return Some(Role::Drafts),
            NameAttribute::Trash => return Some(Role::Trash),
            NameAttribute::Junk => return Some(Role::Junk),
            NameAttribute::Archive | NameAttribute::All => return Some(Role::Archive),
            _ => {}
        }
    }
    if path.eq_ignore_ascii_case("INBOX") {
        return Some(Role::Inbox);
    }
    let last = path.rsplit(['/', '.']).next().unwrap_or(path).to_ascii_lowercase();
    match last.as_str() {
        "sent" | "sent items" | "sent messages" | "sent mail" => Some(Role::Sent),
        "drafts" | "draft" => Some(Role::Drafts),
        "trash" | "deleted items" | "deleted messages" | "bin" => Some(Role::Trash),
        "junk" | "spam" | "junk e-mail" | "junk email" => Some(Role::Junk),
        "archive" | "archives" => Some(Role::Archive),
        _ => None,
    }
}

pub async fn list_folders(session: &mut ImapSession) -> AppResult<Vec<RemoteFolder>> {
    let names: Vec<_> = io("LIST", async {
        session.list(Some(""), Some("*")).await?.try_collect::<Vec<_>>().await
    })
    .await?;
    let mut out = Vec::new();
    for n in &names {
        let attrs = n.attributes();
        if attrs.iter().any(|a| matches!(a, NameAttribute::NoSelect | NameAttribute::Flagged)) {
            continue;
        }
        let path = n.name().to_string();
        let role = detect_role(&path, attrs);
        let display = decode_utf7(&path);
        let mut name = match n.delimiter() {
            Some(d) => display.rsplit(d).next().unwrap_or(&display).to_string(),
            None => display.clone(),
        };
        if role == Some(Role::Inbox) {
            name = "Inbox".into();
        }
        out.push(RemoteFolder { path, name, role });
    }
    // Only one folder per role: prefer the server-flagged / first one, demote the rest to plain folders.
    let mut seen = std::collections::HashSet::new();
    for f in out.iter_mut() {
        if let Some(r) = f.role {
            if !seen.insert(r) {
                f.role = None;
            }
        }
    }
    Ok(out)
}

// ---------------- message operations ----------------

fn quote_mailbox(path: &str) -> AppResult<String> {
    if path.chars().any(|c| c == '\r' || c == '\n' || c == '\0') {
        return Err(AppError::invalid("invalid folder name"));
    }
    Ok(path.to_string())
}

pub async fn select(session: &mut ImapSession, path: &str) -> AppResult<async_imap::types::Mailbox> {
    quote_mailbox(path)?;
    io("SELECT", session.select(path)).await
}

pub async fn store_flag(session: &mut ImapSession, uid: Uid, flag: &str, on: bool) -> AppResult<()> {
    let q = format!("{}FLAGS.SILENT ({flag})", if on { "+" } else { "-" });
    io("STORE", async {
        let s = session.uid_store(uid.to_string(), q).await?;
        let _: Vec<_> = s.try_collect().await?;
        Ok(())
    })
    .await
}

pub async fn has_capability(session: &mut ImapSession, cap: &str) -> AppResult<bool> {
    let caps = io("CAPABILITY", session.capabilities()).await?;
    Ok(caps.has_str(cap))
}

/// Move a message (current folder must be selected). Uses MOVE when available, otherwise COPY + delete.
pub async fn move_uid(session: &mut ImapSession, uid: Uid, dest: &str, has_move: bool) -> AppResult<()> {
    quote_mailbox(dest)?;
    if has_move {
        return io("MOVE", session.uid_mv(uid.to_string(), dest)).await;
    }
    io("COPY", session.uid_copy(uid.to_string(), dest)).await?;
    delete_uid(session, uid).await
}

/// Flag \Deleted and expunge just this UID (UIDPLUS) or the whole selected mailbox's deleted set.
pub async fn delete_uid(session: &mut ImapSession, uid: Uid) -> AppResult<()> {
    store_flag(session, uid, "\\Deleted", true).await?;
    let uidplus = has_capability(session, "UIDPLUS").await?;
    io("EXPUNGE", async {
        if uidplus {
            let s = session.uid_expunge(uid.to_string()).await?;
            let _: Vec<_> = s.try_collect().await?;
        } else {
            let s = session.expunge().await?;
            let _: Vec<_> = s.try_collect().await?;
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf7_decoding() {
        assert_eq!(decode_utf7("INBOX"), "INBOX");
        assert_eq!(decode_utf7("Entw&APw-rfe"), "Entwürfe");
        assert_eq!(decode_utf7("Caf&AOk-"), "Café");
        assert_eq!(decode_utf7("A&--B"), "A&-B");
        assert_eq!(decode_utf7("&bad"), "&bad");
        assert_eq!(decode_utf7("&ZeVnLIqe-"), "日本語");
    }

    #[test]
    fn role_from_attributes_and_names() {
        assert_eq!(detect_role("Weird", &[NameAttribute::Sent]), Some(Role::Sent));
        assert_eq!(detect_role("[Gmail]/All Mail", &[NameAttribute::All]), Some(Role::Archive));
        assert_eq!(detect_role("inbox", &[]), Some(Role::Inbox));
        assert_eq!(detect_role("INBOX.Sent Items", &[]), Some(Role::Sent));
        assert_eq!(detect_role("Deleted Items", &[]), Some(Role::Trash));
        assert_eq!(detect_role("Spam", &[]), Some(Role::Junk));
        assert_eq!(detect_role("Projects", &[]), None);
    }
}
