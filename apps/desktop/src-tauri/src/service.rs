//! Application service: every IPC command is a method here, so the same logic runs under Tauri and
//! in the integration tests (with an in-memory secret store and no webview).

use crate::autoconfig;
use crate::error::{AppError, AppResult, ErrorCode};
use crate::events::EventSink;
use crate::imap::{self, ImapSession};
use crate::mime::{self, BuildInput};
use crate::presets;
use crate::sanitize::{sanitize_html, SanitizeOptions};
use crate::secrets::{account_key, SecretStore};
use crate::smtp;
use crate::store::{AccountRow, FolderRow, OutboxKind, Store};
use crate::unlisted::api::{ApiClient, ApiConfig};
use crate::unlisted::{self, ops as uops};
use crate::sync::{self, AccountWorker, Ctx};
use crate::types::*;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const COLORS: [&str; 6] = ["#5eead4", "#7dd3fc", "#c4b5fd", "#fda4af", "#fcd34d", "#86efac"];
const MAX_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES: u64 = 35 * 1024 * 1024;

pub struct Mail {
    pub store: Arc<Store>,
    pub secrets: Arc<dyn SecretStore>,
    pub events: EventSink,
    workers: Mutex<HashMap<AccountId, AccountWorker>>,
    temp_dir: PathBuf,
    api_cfg: ApiConfig,
    clients: Mutex<HashMap<AccountId, Arc<ApiClient>>>,
    /// Idempotency keys of sends whose outcome is unknown (network failure), reused on the retry.
    idem: Mutex<HashMap<String, String>>,
    oauth: Arc<crate::oauth::OAuthRuntime>,
}

// ---------------- pure helpers ----------------

pub fn safe_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').trim().to_string();
    let mut cleaned: String = cleaned.chars().take(120).collect();
    if cleaned.is_empty() {
        cleaned = "attachment".into();
    }
    let stem = cleaned.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.ends_with(|c: char| c.is_ascii_digit()));
    if reserved {
        cleaned.insert(0, '_');
    }
    cleaned
}

/// Extensions that would execute code if opened by the OS shell; attachments with these are save-only.
pub fn is_dangerous_extension(filename: &str) -> bool {
    const BAD: [&str; 33] = [
        "exe", "bat", "cmd", "com", "scr", "pif", "msi", "msp", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta",
        "cpl", "reg", "lnk", "jar", "dll", "inf", "url", "scf", "gadget", "application", "appx", "msix", "chm", "iso", "vhd", "sh",
    ];
    let lower = filename.to_ascii_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    BAD.contains(&ext)
}

pub fn validate_config(email: &str, cfg: &ServerConfig) -> AppResult<()> {
    presets::domain_of(email).ok_or_else(|| AppError::invalid("invalid email address"))?;
    let host_ok = |h: &str| {
        !h.is_empty() && h.len() <= 253 && h.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
    };
    if !host_ok(cfg.imap_host.trim()) {
        return Err(AppError::invalid("IMAP host is missing or invalid"));
    }
    if !host_ok(cfg.smtp_host.trim()) {
        return Err(AppError::invalid("SMTP host is missing or invalid"));
    }
    if cfg.imap_port == 0 || cfg.smtp_port == 0 {
        return Err(AppError::invalid("port must be between 1 and 65535"));
    }
    if cfg.username.trim().is_empty() || cfg.username.chars().any(char::is_control) {
        return Err(AppError::invalid("username is missing or invalid"));
    }
    Ok(())
}

/// How a folder is addressed in a queued move: JMAP mailbox id (unlisted) or IMAP path.
fn dest_ref(f: &FolderRow, remote: bool) -> AppResult<String> {
    if remote {
        f.remote_id.clone().ok_or_else(|| AppError::invalid("folder is not synced yet"))
    } else {
        Ok(f.path.clone())
    }
}

fn parse_id(id: &str) -> AppResult<i64> {
    id.parse().map_err(|_| AppError::invalid("invalid id"))
}

impl Mail {
    pub fn new(store: Arc<Store>, secrets: Arc<dyn SecretStore>, events: EventSink, temp_dir: PathBuf) -> Arc<Self> {
        Self::with_api(store, secrets, events, temp_dir, ApiConfig::from_env())
    }

    /// Like `new`, with an explicit API endpoint (tests; `ApiConfig::from_env` is the debug-build override).
    pub fn with_api(store: Arc<Store>, secrets: Arc<dyn SecretStore>, events: EventSink, temp_dir: PathBuf, api_cfg: ApiConfig) -> Arc<Self> {
        Self::with_oauth(store, secrets, events, temp_dir, api_cfg, crate::oauth::OAuthRuntime::disabled())
    }

    /// Like `with_api`, with an explicit OAuth runtime (production wiring and OAuth tests).
    pub fn with_oauth(
        store: Arc<Store>,
        secrets: Arc<dyn SecretStore>,
        events: EventSink,
        temp_dir: PathBuf,
        api_cfg: ApiConfig,
        oauth: Arc<crate::oauth::OAuthRuntime>,
    ) -> Arc<Self> {
        Arc::new(Self {
            store,
            secrets,
            events,
            workers: Mutex::new(HashMap::new()),
            temp_dir,
            api_cfg,
            clients: Mutex::new(HashMap::new()),
            idem: Mutex::new(HashMap::new()),
            oauth,
        })
    }

    fn ctx(&self, account_id: &str) -> Ctx {
        Ctx {
            store: self.store.clone(),
            secrets: self.secrets.clone(),
            events: self.events.clone(),
            account_id: account_id.to_string(),
            oauth: self.oauth.clone(),
        }
    }

    /// Start sync workers for every stored account (call once, inside the tokio runtime).
    pub fn start(&self) -> AppResult<()> {
        self.cleanup_temp();
        for row in self.store.list_account_rows()? {
            self.spawn_worker(&row.id);
        }
        Ok(())
    }

    fn spawn_worker(&self, account_id: &str) {
        let kind = self.store.get_account_row(account_id).map(|r| r.kind).unwrap_or(AccountType::Imap);
        let w = match kind {
            AccountType::Imap => AccountWorker::spawn(self.ctx(account_id)),
            AccountType::Unlisted => match self.client_for(account_id) {
                Ok(api) => AccountWorker::spawn_with(self.ctx(account_id), move |ctx, pokes| {
                    let api = api.clone();
                    async move { unlisted::sync::run_session(ctx, pokes, api).await }
                }),
                Err(e) => {
                    tracing::error!("could not start the unlisted client: {}", e.message);
                    return;
                }
            },
        };
        if let Some(old) = self.workers.lock().unwrap().insert(account_id.to_string(), w) {
            old.stop();
        }
    }

    /// The API client (and session cookie) of an unlisted account, created on first use.
    fn client_for(&self, account_id: &str) -> AppResult<Arc<ApiClient>> {
        if let Some(c) = self.clients.lock().unwrap().get(account_id) {
            return Ok(c.clone());
        }
        let c = ApiClient::new(self.api_cfg.clone())?;
        c.load_cookie(self.secrets.clone(), account_id)?;
        self.clients.lock().unwrap().insert(account_id.to_string(), c.clone());
        Ok(c)
    }

    fn row_of(&self, message: &crate::store::MessageRow) -> AppResult<AccountRow> {
        self.store.get_account_row(&message.account_id)
    }

    /// Queue a server-side change for a message (IMAP: by folder + UID; unlisted: by JMAP email id).
    fn queue(&self, row: &crate::store::MessageRow, kind: &OutboxKind) -> AppResult<()> {
        self.store.push_op_remote(&row.account_id, row.folder_id, row.uid, row.remote_id.as_deref(), kind)
    }

    fn poke_ops(&self, account_id: &str) {
        if let Some(w) = self.workers.lock().unwrap().get(account_id) {
            w.ops_pending();
        }
    }

    pub fn shutdown(&self) {
        for w in self.workers.lock().unwrap().values() {
            w.stop();
        }
        if let Err(e) = self.store.flush() {
            tracing::warn!("final flush failed: {e}");
        }
        self.cleanup_temp();
    }

    fn cleanup_temp(&self) {
        let _ = std::fs::remove_dir_all(&self.temp_dir);
    }

    fn password_for(&self, account_id: &str) -> AppResult<String> {
        self.secrets
            .get(&account_key(account_id))?
            .ok_or_else(|| AppError::new(ErrorCode::AuthFailed, "no stored password for this account"))
    }

    pub async fn session_for(&self, account_id: &str) -> AppResult<(ImapSession, AccountRow)> {
        let row = self.store.get_account_row(account_id)?;
        let s = if row.auth == AuthKind::Oauth {
            let tokens = self.tokens_for(&row)?;
            imap::connect_oauth(&row.config, &row.email, &tokens).await?
        } else {
            let pw = self.password_for(account_id)?;
            imap::connect(&row.config, &pw).await?
        };
        Ok((s, row))
    }

    fn tokens_for(&self, row: &AccountRow) -> AppResult<Arc<crate::oauth::TokenManager>> {
        let provider = crate::oauth::oauth_for_account(row.provider).ok_or_else(|| AppError::internal("OAuth account without a provider"))?;
        self.oauth.manager(&row.id, provider, &row.email, self.secrets.clone())
    }

    // ---------------- accounts ----------------

    pub async fn discover_config(&self, email: &str) -> AppResult<DiscoveredConfig> {
        let mut found = autoconfig::discover(email).await?;
        // Offer OAuth only when the provider supports it AND this build has a client id for it.
        found.oauth = crate::oauth::provider_for_email(email).filter(|p| self.oauth.available(*p));
        Ok(found)
    }

    /// Sign in with Google/Microsoft in the system browser and add the account. The address comes from
    /// the provider's identity token. Errors: `oauth_unavailable`, `oauth_cancelled`, `oauth_denied`, `network`, `server`.
    pub async fn add_oauth_account(&self, provider: OAuthProvider, login_hint: Option<&str>, display_name: Option<&str>) -> AppResult<Account> {
        let display_name = display_name.map(str::trim).unwrap_or("");
        if display_name.chars().any(char::is_control) {
            return Err(AppError::invalid("invalid display name"));
        }
        let signed = self.oauth.sign_in(provider, login_hint).await?;
        let Some(refresh) = signed.tokens.refresh_token.clone() else {
            return Err(AppError::server("the provider did not grant offline access; try again and accept every permission"));
        };
        let existing = self.store.list_account_rows()?;
        if existing.iter().any(|a| a.email.eq_ignore_ascii_case(&signed.email)) {
            return Err(AppError::invalid("this account is already added"));
        }
        let row = AccountRow {
            id: uuid::Uuid::new_v4().to_string(),
            email: signed.email.clone(),
            display_name: if display_name.is_empty() { signed.email.clone() } else { display_name.to_string() },
            provider: crate::oauth::account_provider(provider),
            color: COLORS[existing.len() % COLORS.len()].to_string(),
            status: AccountStatus::Syncing,
            last_sync_at: None,
            config: signed.server.clone(),
            kind: AccountType::Imap,
            auth: AuthKind::Oauth,
        };
        self.secrets.set(&crate::oauth::refresh_key(&row.id), &refresh)?;
        if let Err(e) = self.store.insert_account(&row) {
            let _ = self.secrets.delete(&crate::oauth::refresh_key(&row.id));
            return Err(e);
        }
        let tokens = self.tokens_for(&row)?;
        tokens.seed(&signed.tokens.access_token, signed.tokens.expires_in).await;
        self.spawn_worker(&row.id);
        Ok(Store::account_view(&row))
    }

    /// Abort the browser sign-in in progress (the pending `add_oauth_account` / `reauth_oauth` fails with `oauth_cancelled`).
    pub fn cancel_oauth(&self) {
        self.oauth.cancel();
    }

    /// Sign in again (after `auth_error`). The browser must sign in as the same address.
    pub async fn reauth_oauth(&self, account_id: &str) -> AppResult<Account> {
        let row = self.store.get_account_row(account_id)?;
        if row.auth != AuthKind::Oauth {
            return Err(AppError::invalid("this account does not use OAuth sign-in"));
        }
        let provider = crate::oauth::oauth_for_account(row.provider).ok_or_else(|| AppError::internal("OAuth account without a provider"))?;
        let signed = self.oauth.sign_in(provider, Some(&row.email)).await?;
        if !signed.email.eq_ignore_ascii_case(&row.email) {
            return Err(AppError::invalid(format!("you signed in as a different address; sign in as {}", row.email)));
        }
        if let Some(refresh) = signed.tokens.refresh_token.as_deref() {
            self.secrets.set(&crate::oauth::refresh_key(&row.id), refresh)?;
        } else if self.secrets.get(&crate::oauth::refresh_key(&row.id))?.is_none() {
            return Err(AppError::server("the provider did not grant offline access; try again and accept every permission"));
        }
        self.oauth.forget(&row.id);
        let tokens = self.tokens_for(&row)?;
        tokens.seed(&signed.tokens.access_token, signed.tokens.expires_in).await;
        self.store.set_account_status(&row.id, AccountStatus::Syncing)?;
        self.spawn_worker(&row.id);
        Ok(Store::account_view(&self.store.get_account_row(&row.id)?))
    }

    pub async fn test_connection(&self, email: &str, password: &str, config: &ServerConfig) -> AppResult<()> {
        validate_config(email, config)?;
        if password.is_empty() {
            return Err(AppError::invalid("password is empty"));
        }
        let mut s = imap::connect(config, password).await?;
        let _ = s.logout().await;
        smtp::test(config, password).await
    }

    pub async fn add_account(&self, email: &str, display_name: &str, password: &str, config: &ServerConfig) -> AppResult<Account> {
        let email = email.trim().to_string();
        validate_config(&email, config)?;
        if password.is_empty() {
            return Err(AppError::invalid("password is empty"));
        }
        if display_name.chars().any(char::is_control) {
            return Err(AppError::invalid("invalid display name"));
        }
        let existing = self.store.list_account_rows()?;
        if existing.iter().any(|a| a.email.eq_ignore_ascii_case(&email)) {
            return Err(AppError::invalid("this account is already added"));
        }
        let domain = presets::domain_of(&email).unwrap_or_default();
        let row = AccountRow {
            id: uuid::Uuid::new_v4().to_string(),
            email: email.clone(),
            display_name: if display_name.trim().is_empty() { email.clone() } else { display_name.trim().to_string() },
            provider: presets::provider_for_domain(&domain),
            color: COLORS[existing.len() % COLORS.len()].to_string(),
            status: AccountStatus::Syncing,
            last_sync_at: None,
            config: config.clone(),
            kind: AccountType::Imap,
            auth: AuthKind::Password,
        };
        self.secrets.set(&account_key(&row.id), password)?;
        if let Err(e) = self.store.insert_account(&row) {
            let _ = self.secrets.delete(&account_key(&row.id));
            return Err(e);
        }
        self.spawn_worker(&row.id);
        Ok(Store::account_view(&row))
    }

    /// Sign in to the unlisted API and add the account. The password is used for this one request and dropped;
    /// only the session cookie is kept (credential store). Errors: `auth_failed`, `totp_required`,
    /// `totp_invalid`, `rate_limited`, `network`, `server`.
    pub async fn add_unlisted_account(&self, email: &str, password: &str, totp_code: Option<&str>, display_name: Option<&str>) -> AppResult<Account> {
        let email = email.trim().to_string();
        if !unlisted::is_unlisted_address(&email) {
            return Err(AppError::invalid("this is not an unlisted address"));
        }
        if password.is_empty() {
            return Err(AppError::invalid("password is empty"));
        }
        let display_name = display_name.map(str::trim).unwrap_or("");
        if display_name.chars().any(char::is_control) {
            return Err(AppError::invalid("invalid display name"));
        }
        let existing = self.store.list_account_rows()?;
        if existing.iter().any(|a| a.email.eq_ignore_ascii_case(&email)) {
            return Err(AppError::invalid("this account is already added"));
        }
        let api = ApiClient::new(self.api_cfg.clone())?;
        api.login(&email, password, totp_code).await?;
        let row = AccountRow {
            id: uuid::Uuid::new_v4().to_string(),
            email: email.clone(),
            display_name: if display_name.is_empty() { email.clone() } else { display_name.to_string() },
            provider: Provider::Unlisted,
            color: COLORS[existing.len() % COLORS.len()].to_string(),
            status: AccountStatus::Syncing,
            last_sync_at: None,
            // unlisted accounts have no IMAP/SMTP settings; the config stays empty.
            config: ServerConfig {
                imap_host: String::new(),
                imap_port: 0,
                imap_security: Security::Tls,
                smtp_host: String::new(),
                smtp_port: 0,
                smtp_security: Security::Tls,
                username: email.clone(),
            },
            kind: AccountType::Unlisted,
            auth: AuthKind::Session,
        };
        // Verify the mailbox exists before saving anything (an account with no mailbox cannot sync).
        let session = api.session().await;
        let check = session.and_then(|s| unlisted::api::pick_jmap_account(&s, &email).map(|_| ()));
        if let Err(e) = check {
            api.logout().await;
            return Err(e);
        }
        api.persist_to(self.secrets.clone(), &row.id);
        if let Err(e) = self.persist_cookie(&api, &row.id) {
            api.logout().await;
            return Err(e);
        }
        if let Err(e) = self.store.insert_account(&row) {
            let _ = self.secrets.delete(&account_key(&row.id));
            api.logout().await;
            return Err(e);
        }
        self.clients.lock().unwrap().insert(row.id.clone(), api);
        self.spawn_worker(&row.id);
        Ok(Store::account_view(&row))
    }

    fn persist_cookie(&self, api: &ApiClient, account_id: &str) -> AppResult<()> {
        let token = api.cookie_value().ok_or_else(|| AppError::server("the mail server did not start a session"))?;
        self.secrets.set(&account_key(account_id), &token)
    }

    /// Re-sign in an unlisted account (after `auth_error`); same errors as `add_unlisted_account`.
    async fn relogin_unlisted(&self, row: &AccountRow, password: &str, totp_code: Option<&str>) -> AppResult<()> {
        let api = ApiClient::new(self.api_cfg.clone())?;
        api.login(&row.email, password, totp_code).await?;
        self.persist_cookie(&api, &row.id)?;
        api.persist_to(self.secrets.clone(), &row.id);
        self.clients.lock().unwrap().insert(row.id.clone(), api);
        Ok(())
    }

    /// Change display name, password and/or server settings (used to repair `auth_error`). When the
    /// password or config changes the new combination is tested before anything is saved.
    pub async fn update_account(
        &self,
        account_id: &str,
        display_name: Option<&str>,
        password: Option<&str>,
        config: Option<&ServerConfig>,
        totp_code: Option<&str>,
    ) -> AppResult<Account> {
        let row = self.store.get_account_row(account_id)?;
        if row.kind == AccountType::Unlisted {
            return self.update_unlisted(&row, display_name, password, totp_code).await;
        }
        if let Some(n) = display_name {
            if n.chars().any(char::is_control) {
                return Err(AppError::invalid("invalid display name"));
            }
        }
        if row.auth == AuthKind::Oauth && (password.is_some() || config.is_some()) {
            return Err(AppError::invalid("this account signs in with OAuth; use reauth_oauth to sign in again"));
        }
        if password.is_some_and(str::is_empty) {
            return Err(AppError::invalid("password is empty"));
        }
        let new_cfg = config.cloned().unwrap_or_else(|| row.config.clone());
        if config.is_some() {
            validate_config(&row.email, &new_cfg)?;
        }
        if password.is_some() || config.is_some() {
            let pw = match password {
                Some(p) => p.to_string(),
                None => self.password_for(account_id)?,
            };
            self.test_connection(&row.email, &pw, &new_cfg).await?;
            if password.is_some() {
                self.secrets.set(&account_key(account_id), &pw)?;
            }
        }
        let name = match display_name.map(str::trim) {
            Some(n) if !n.is_empty() => n.to_string(),
            _ => row.display_name.clone(),
        };
        self.store.update_account_settings(account_id, &name, &new_cfg)?;
        if password.is_some() || config.is_some() {
            self.spawn_worker(account_id); // restart with the new credentials/settings
        }
        Ok(Store::account_view(&self.store.get_account_row(account_id)?))
    }

    /// unlisted accounts: rename, and/or sign in again (`password` + optional `totpCode`) to repair `auth_error`.
    async fn update_unlisted(&self, row: &AccountRow, display_name: Option<&str>, password: Option<&str>, totp_code: Option<&str>) -> AppResult<Account> {
        if let Some(n) = display_name {
            if n.chars().any(char::is_control) {
                return Err(AppError::invalid("invalid display name"));
            }
        }
        if password.is_some_and(str::is_empty) {
            return Err(AppError::invalid("password is empty"));
        }
        if let Some(pw) = password {
            self.relogin_unlisted(row, pw, totp_code).await?;
        }
        let name = match display_name.map(str::trim) {
            Some(n) if !n.is_empty() => n.to_string(),
            _ => row.display_name.clone(),
        };
        self.store.update_account_settings(&row.id, &name, &row.config)?;
        if password.is_some() {
            self.spawn_worker(&row.id); // restart with the new session
        }
        Ok(Store::account_view(&self.store.get_account_row(&row.id)?))
    }

    pub async fn list_thread(&self, thread_id: &str) -> AppResult<Vec<MessageSummary>> {
        if thread_id.is_empty() || thread_id.len() > 1000 {
            return Err(AppError::invalid("invalid thread id"));
        }
        if thread_id.starts_with("jmap:") {
            // Older members of the conversation may be outside the synced window: pull them in (best effort).
            if let Some(acc) = self.store.account_of_thread(thread_id)? {
                if let (Ok(row), Ok(api)) = (self.store.get_account_row(&acc), self.client_for(&acc)) {
                    if let Err(e) = uops::complete_thread(&self.store, &api, &row, thread_id).await {
                        tracing::info!("thread completion skipped: {}", e.message);
                    }
                }
            }
        }
        self.store.list_thread(thread_id)
    }

    /// Discard a draft: expunge it on the server (through the outbox) and locally.
    pub fn delete_draft(&self, id: &str) -> AppResult<()> {
        let id = parse_id(id)?;
        let row = self.store.get_message_row(id)?;
        let folder = self.store.get_folder(row.folder_id)?;
        if folder.role != Some(Role::Drafts) {
            return Err(AppError::invalid("message is not a draft"));
        }
        self.queue(&row, &OutboxKind::Delete(None))?;
        self.store.delete_message_local(id)?;
        self.emit_changed([(row.account_id, row.folder_id)].into_iter().collect());
        Ok(())
    }

    pub async fn remove_account(&self, account_id: &str) -> AppResult<()> {
        let row = self.store.get_account_row(account_id)?;
        if let Some(w) = self.workers.lock().unwrap().remove(account_id) {
            w.stop();
        }
        if row.kind == AccountType::Unlisted {
            // End the server-side session too (best effort: the local data goes either way).
            if let Ok(api) = self.client_for(account_id) {
                api.logout().await;
            }
            self.clients.lock().unwrap().remove(account_id);
        }
        self.store.delete_account(account_id)?;
        self.secrets.delete(&account_key(account_id))?;
        self.secrets.delete(&crate::oauth::refresh_key(account_id))?;
        self.oauth.forget(account_id);
        Ok(())
    }

    pub fn list_accounts(&self) -> AppResult<Vec<Account>> {
        Ok(self.store.list_account_rows()?.iter().map(Store::account_view).collect())
    }

    pub fn list_folders(&self, account_id: Option<&str>) -> AppResult<Vec<Folder>> {
        self.store.list_folders(account_id)
    }

    pub fn sync_now(&self, account_id: Option<&str>) -> AppResult<()> {
        let workers = self.workers.lock().unwrap();
        match account_id {
            Some(id) => workers.get(id).ok_or_else(|| AppError::not_found("account not found"))?.sync_now(),
            None => workers.values().for_each(AccountWorker::sync_now),
        }
        Ok(())
    }

    // ---------------- messages ----------------

    pub fn list_messages(&self, mailbox: &MailboxRef, cursor: Option<&str>, limit: u32) -> AppResult<Page<MessageSummary>> {
        self.store.list_messages(mailbox, cursor, limit)
    }

    pub fn search(&self, query: &str, account_id: Option<&str>, cursor: Option<&str>, limit: u32) -> AppResult<Page<MessageSummary>> {
        if query.len() > 500 {
            return Err(AppError::invalid("query too long"));
        }
        self.store.search(query, account_id, cursor, limit)
    }

    async fn ensure_body(&self, id: i64) -> AppResult<()> {
        let row = self.store.get_message_row(id)?;
        if row.body_fetched {
            return Ok(());
        }
        if let Some(remote) = &row.remote_id {
            let acc = self.row_of(&row)?;
            let api = self.client_for(&row.account_id)?;
            return uops::fetch_body(&self.store, &api, &acc, id, remote).await.map_err(|e| self.on_api_error(&row.account_id, e));
        }
        let folder = self.store.get_folder(row.folder_id)?;
        let (mut s, _) = self.session_for(&row.account_id).await?;
        let raw = sync::fetch_raw(&mut s, &folder.path, row.uid).await;
        let _ = s.logout().await;
        sync::ingest_body(&self.store, id, &raw?)?;
        Ok(())
    }

    fn detail(&self, id: i64, allow_remote: bool) -> AppResult<MessageDetail> {
        let row = self.store.get_message_row(id)?;
        let atts = self.store.attachments_of(id, true)?;
        let allow_remote = allow_remote || row.remote_allowed;
        let mut opts = SanitizeOptions { allow_remote, ..Default::default() };
        for a in &atts {
            if let (Some(cid), Some(data)) = (&a.content_id, &a.data) {
                opts.cid_images.insert(cid.clone(), (a.mime.clone(), data.clone()));
            }
        }
        let (html, blocked) = match row.body_html.as_deref() {
            Some(h) => {
                let s = sanitize_html(h, &opts);
                (Some(s.html), s.remote_blocked)
            }
            None => (None, 0),
        };
        Ok(MessageDetail {
            summary: row.summary,
            cc: row.cc,
            bcc: row.bcc,
            reply_to: row.reply_to,
            message_id_header: row.message_id_hdr,
            html,
            text: row.body_text,
            remote_content_blocked: blocked,
            remote_content_allowed: allow_remote,
            attachments: atts
                .iter()
                .map(|a| Attachment {
                    id: a.idx.to_string(),
                    filename: a.filename.clone(),
                    mime_type: a.mime.clone(),
                    size: a.size,
                    inline: a.inline,
                })
                .collect(),
        })
    }

    pub async fn get_message(&self, id: &str) -> AppResult<MessageDetail> {
        let id = parse_id(id)?;
        self.ensure_body(id).await?;
        self.detail(id, false)
    }

    pub async fn load_remote_content(&self, id: &str) -> AppResult<MessageDetail> {
        let id = parse_id(id)?;
        self.ensure_body(id).await?;
        self.store.set_remote_allowed(id)?;
        self.detail(id, true)
    }

    pub fn set_flags(&self, ids: &[String], unread: Option<bool>, starred: Option<bool>) -> AppResult<()> {
        if unread.is_none() && starred.is_none() {
            return Ok(());
        }
        let mut touched = std::collections::HashSet::new();
        let mut changed: HashMap<AccountId, Vec<FolderId>> = HashMap::new();
        for id in ids {
            let id = parse_id(id)?;
            let row = self.store.get_message_row(id)?;
            self.store.set_flags_local(&[id], unread, starred)?;
            if let Some(u) = unread {
                self.queue(&row, &OutboxKind::SetSeen(!u))?;
            }
            if let Some(s) = starred {
                self.queue(&row, &OutboxKind::SetFlagged(s))?;
            }
            touched.insert(row.account_id.clone());
            let e = changed.entry(row.account_id).or_default();
            if !e.contains(&row.folder_id.to_string()) {
                e.push(row.folder_id.to_string());
            }
        }
        for a in &touched {
            self.poke_ops(a);
        }
        for (account_id, folder_ids) in changed {
            (self.events)(AppEvent::MessagesChanged(MessagesChangedEvent { account_id, folder_ids }));
        }
        Ok(())
    }

    pub fn move_messages(&self, ids: &[String], to: &MoveTarget) -> AppResult<()> {
        let mut touched = std::collections::HashSet::new();
        for id in ids {
            let id = parse_id(id)?;
            let row = self.store.get_message_row(id)?;
            let dest = match to {
                MoveTarget::Role { role } => self
                    .store
                    .folder_by_role(&row.account_id, *role)?
                    .ok_or_else(|| AppError::invalid(format!("this account has no {} folder", role.as_str())))?,
                MoveTarget::Folder { folder_id } => {
                    let f = self.store.get_folder(parse_id(folder_id)?)?;
                    if f.account_id != row.account_id {
                        return Err(AppError::invalid("cannot move mail between accounts"));
                    }
                    f
                }
            };
            if dest.id == row.folder_id {
                continue;
            }
            self.queue(&row, &OutboxKind::Move(dest_ref(&dest, row.remote_id.is_some())?))?;
            self.store.delete_message_local(id)?;
            touched.insert((row.account_id.clone(), row.folder_id));
        }
        self.emit_changed(touched);
        Ok(())
    }

    pub fn delete_messages(&self, ids: &[String]) -> AppResult<()> {
        let mut touched = std::collections::HashSet::new();
        for id in ids {
            let id = parse_id(id)?;
            let row = self.store.get_message_row(id)?;
            let folder = self.store.get_folder(row.folder_id)?;
            let kind = if folder.role == Some(Role::Trash) {
                OutboxKind::Delete(None)
            } else {
                let trash = self
                    .store
                    .folder_by_role(&row.account_id, Role::Trash)?
                    .ok_or_else(|| AppError::invalid("this account has no Trash folder"))?;
                OutboxKind::Delete(Some(dest_ref(&trash, row.remote_id.is_some())?))
            };
            self.queue(&row, &kind)?;
            self.store.delete_message_local(id)?;
            touched.insert((row.account_id.clone(), row.folder_id));
        }
        self.emit_changed(touched);
        Ok(())
    }

    fn emit_changed(&self, touched: std::collections::HashSet<(AccountId, i64)>) {
        let mut by_account: HashMap<AccountId, Vec<FolderId>> = HashMap::new();
        for (a, f) in touched {
            by_account.entry(a).or_default().push(f.to_string());
        }
        for (account_id, folder_ids) in by_account {
            self.poke_ops(&account_id);
            (self.events)(AppEvent::MessagesChanged(MessagesChangedEvent { account_id, folder_ids }));
        }
    }

    // ---------------- compose ----------------

    async fn load_attachments(&self, draft: &Draft) -> AppResult<Vec<(String, String, Vec<u8>)>> {
        let mut out = Vec::new();
        let mut total = 0u64;
        let add = |name: String, data: Vec<u8>, total: &mut u64, out: &mut Vec<(String, String, Vec<u8>)>| -> AppResult<()> {
            if data.len() as u64 > MAX_ATTACHMENT_BYTES {
                return Err(AppError::invalid("attachment is larger than 25 MB"));
            }
            *total += data.len() as u64;
            if *total > MAX_TOTAL_ATTACHMENT_BYTES {
                return Err(AppError::invalid("attachments are larger than 35 MB in total"));
            }
            out.push((name.clone(), mime::guess_mime(&name).to_string(), data));
            Ok(())
        };
        let mut existing: Vec<(String, String)> = vec![];
        for a in &draft.attachments {
            match a {
                DraftAttachment::Path { path } => {
                    let p = Path::new(path);
                    if !p.is_absolute() {
                        return Err(AppError::invalid("attachment path must be absolute"));
                    }
                    let meta = tokio::fs::metadata(p).await.map_err(|_| AppError::not_found("attachment file not found"))?;
                    if !meta.is_file() {
                        return Err(AppError::invalid("attachment is not a file"));
                    }
                    if meta.len() > MAX_ATTACHMENT_BYTES {
                        return Err(AppError::invalid("attachment is larger than 25 MB"));
                    }
                    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("attachment").to_string();
                    let data = tokio::fs::read(p).await?;
                    add(name, data, &mut total, &mut out)?;
                }
                DraftAttachment::Existing { message_id, attachment_id } => {
                    existing.push((message_id.clone(), attachment_id.clone()));
                }
            }
        }
        // Forwarding carries the original's attachments along (without duplicating explicit entries).
        if let Some(fwd) = &draft.forward_of {
            let fid = parse_id(fwd)?;
            self.ensure_body(fid).await?;
            for a in self.store.attachments_of(fid, false)?.into_iter().filter(|a| !a.inline) {
                let pair = (fwd.clone(), a.idx.to_string());
                if !existing.contains(&pair) {
                    existing.push(pair);
                }
            }
        }
        for (mid, aid) in existing {
            let (name, data) = self.attachment_bytes(&mid, &aid).await?;
            add(name, data, &mut total, &mut out)?;
        }
        Ok(out)
    }

    fn build_for(&self, row: &AccountRow, draft: &Draft, atts: Vec<(String, String, Vec<u8>)>, include_bcc: bool, is_draft: bool) -> AppResult<(Vec<u8>, String)> {
        let domain = presets::domain_of(&row.email).unwrap_or_else(|| "localhost".into());
        let message_id = format!("<{}@{}>", uuid::Uuid::new_v4(), domain);
        let (mut in_reply_to, mut references) = (None, vec![]);
        if let Some(orig) = &draft.in_reply_to {
            let o = self.store.get_message_row(parse_id(orig)?)?;
            if o.account_id != row.id {
                return Err(AppError::invalid("reply target belongs to a different account"));
            }
            in_reply_to = o.message_id_hdr.clone();
            references = o.refs.clone();
            if let Some(m) = &o.message_id_hdr {
                references.push(m.clone());
            }
        }
        let raw = mime::build_message(&BuildInput {
            draft,
            from: Address { name: Some(row.display_name.clone()).filter(|n| n != &row.email), email: row.email.clone() },
            message_id: message_id.clone(),
            in_reply_to,
            references,
            attachments: atts,
            include_bcc,
            is_draft,
        })?;
        Ok((raw, message_id.trim_matches(['<', '>']).to_string()))
    }

    pub async fn save_draft(&self, draft: &Draft) -> AppResult<MessageId> {
        let row = self.store.get_account_row(&draft.account_id)?;
        if row.kind == AccountType::Unlisted {
            return self.save_draft_unlisted(&row, draft).await;
        }
        let drafts = self
            .store
            .folder_by_role(&row.id, Role::Drafts)?
            .ok_or_else(|| AppError::invalid("this account has no Drafts folder (wait for the first sync)"))?;
        let atts = self.load_attachments(draft).await?;
        let (raw, message_id) = self.build_for(&row, draft, atts, true, true)?;
        let (mut s, _) = self.session_for(&row.id).await?;
        let caps = sync::read_caps(&mut s).await?;
        let res: AppResult<MessageId> = async {
            imap::io("APPEND", s.append(&drafts.path, Some("(\\Draft \\Seen)"), None, &raw)).await?;
            if let Some(old) = &draft.id {
                if let Ok(old_row) = self.store.get_message_row(parse_id(old)?) {
                    if old_row.folder_id == drafts.id {
                        imap::select(&mut s, &drafts.path).await?;
                        imap::delete_uid(&mut s, old_row.uid).await?;
                        self.store.delete_message_local(old_row.id)?;
                    }
                }
            }
            sync::sync_folder(&mut s, &self.ctx(&row.id), &drafts, &caps).await?;
            let id = self
                .store
                .find_by_message_id(&row.id, drafts.id, &message_id)?
                .ok_or_else(|| AppError::server("draft was saved but could not be found afterwards"))?;
            Ok(id.to_string())
        }
        .await;
        let _ = s.logout().await;
        if res.is_ok() {
            (self.events)(AppEvent::MessagesChanged(MessagesChangedEvent {
                account_id: row.id.clone(),
                folder_ids: vec![drafts.id.to_string()],
            }));
        }
        res
    }

    pub async fn send(&self, draft: &Draft) -> AppResult<()> {
        let row = self.store.get_account_row(&draft.account_id)?;
        if row.kind == AccountType::Unlisted {
            return self.send_unlisted(&row, draft).await;
        }
        let recipients: Vec<String> = draft.to.iter().chain(&draft.cc).chain(&draft.bcc).map(|a| a.email.trim().to_string()).collect();
        if recipients.is_empty() {
            return Err(AppError::invalid("add at least one recipient"));
        }
        let atts = self.load_attachments(draft).await?;
        let (raw, message_id) = self.build_for(&row, draft, atts.clone(), false, false)?;
        if row.auth == AuthKind::Oauth {
            let tokens = self.tokens_for(&row)?;
            smtp::send_raw_oauth(&row.config, &row.email, &tokens, &row.email, &recipients, &raw).await?;
        } else {
            let password = self.password_for(&row.id)?;
            smtp::send_raw(&row.config, &password, &row.email, &recipients, &raw).await?;
        }

        // Post-send bookkeeping is best effort: the mail has already left.
        if let Err(e) = self.after_send(&row, draft, atts, &message_id).await {
            tracing::warn!("message sent, but updating Sent/Drafts failed: {}", e.message);
        }
        Ok(())
    }

    async fn after_send(&self, row: &AccountRow, draft: &Draft, atts: Vec<(String, String, Vec<u8>)>, message_id: &str) -> AppResult<()> {
        let sent = self.store.folder_by_role(&row.id, Role::Sent)?;
        let old_draft = match &draft.id {
            Some(id) => self.store.get_message_row(parse_id(id)?).ok().filter(|r| {
                self.store.get_folder(r.folder_id).map(|f| f.role == Some(Role::Drafts)).unwrap_or(false)
            }),
            None => None,
        };
        let append_sent = row.provider != Provider::Gmail && sent.is_some();
        if !append_sent && old_draft.is_none() {
            return Ok(());
        }
        let (mut s, _) = self.session_for(&row.id).await?;
        let caps = sync::read_caps(&mut s).await?;
        let res: AppResult<()> = async {
            if let (true, Some(sent)) = (append_sent, &sent) {
                // Rebuild with Bcc so the Sent copy records every recipient; keep the same Message-ID.
                let mut with_bcc = draft.clone();
                with_bcc.id = None;
                let (copy, _) = self.build_for_with_id(row, &with_bcc, atts, message_id)?;
                imap::io("APPEND", s.append(&sent.path, Some("(\\Seen)"), None, &copy)).await?;
                sync::sync_folder(&mut s, &self.ctx(&row.id), sent, &caps).await?;
            }
            if let Some(d) = &old_draft {
                let folder = self.store.get_folder(d.folder_id)?;
                imap::select(&mut s, &folder.path).await?;
                imap::delete_uid(&mut s, d.uid).await?;
                self.store.delete_message_local(d.id)?;
            }
            Ok(())
        }
        .await;
        let _ = s.logout().await;
        res
    }

    fn build_for_with_id(&self, row: &AccountRow, draft: &Draft, atts: Vec<(String, String, Vec<u8>)>, message_id: &str) -> AppResult<(Vec<u8>, String)> {
        let (mut in_reply_to, mut references) = (None, vec![]);
        if let Some(orig) = &draft.in_reply_to {
            let o = self.store.get_message_row(parse_id(orig)?)?;
            in_reply_to = o.message_id_hdr.clone();
            references = o.refs.clone();
            if let Some(m) = &o.message_id_hdr {
                references.push(m.clone());
            }
        }
        let raw = mime::build_message(&BuildInput {
            draft,
            from: Address { name: Some(row.display_name.clone()).filter(|n| n != &row.email), email: row.email.clone() },
            message_id: message_id.to_string(),
            in_reply_to,
            references,
            attachments: atts,
            include_bcc: true,
            is_draft: false,
        })?;
        Ok((raw, message_id.to_string()))
    }

    // ---------------- compose (unlisted accounts) ----------------

    /// A 401 from the API on any on-demand call puts the account into `auth_error` right away.
    fn on_api_error(&self, account_id: &str, e: AppError) -> AppError {
        if e.code == ErrorCode::AuthFailed {
            self.ctx(account_id).set_status(AccountStatus::AuthError, Some(e.message.clone()));
        }
        e
    }

    fn reply_for(&self, row: &AccountRow, draft: &Draft) -> AppResult<uops::ReplyInfo> {
        let Some(orig) = &draft.in_reply_to else { return Ok(uops::ReplyInfo::default()) };
        let o = self.store.get_message_row(parse_id(orig)?)?;
        if o.account_id != row.id {
            return Err(AppError::invalid("reply target belongs to a different account"));
        }
        Ok(uops::reply_info(&o))
    }

    /// The saved draft this one replaces: (local id, JMAP id).
    fn previous_draft(&self, row: &AccountRow, draft: &Draft) -> Option<(i64, String)> {
        let id = parse_id(draft.id.as_ref()?).ok()?;
        let m = self.store.get_message_row(id).ok()?;
        let folder = self.store.get_folder(m.folder_id).ok()?;
        (m.account_id == row.id && folder.role == Some(Role::Drafts)).then(|| m.remote_id.map(|r| (id, r)))?
    }

    async fn save_draft_unlisted(&self, row: &AccountRow, draft: &Draft) -> AppResult<MessageId> {
        let files = self.load_attachments(draft).await?;
        let reply = self.reply_for(row, draft)?;
        let previous = self.previous_draft(row, draft);
        let api = self.client_for(&row.id)?;
        let id = uops::save_draft(&self.store, &api, row, draft, files, reply, previous)
            .await
            .map_err(|e| self.on_api_error(&row.id, e))?;
        if let Ok(Some(drafts)) = self.store.folder_by_role(&row.id, Role::Drafts) {
            (self.events)(AppEvent::MessagesChanged(MessagesChangedEvent { account_id: row.id.clone(), folder_ids: vec![drafts.id.to_string()] }));
        }
        Ok(id.to_string())
    }

    async fn send_unlisted(&self, row: &AccountRow, draft: &Draft) -> AppResult<()> {
        use std::hash::{Hash, Hasher};
        let recipients = draft.to.iter().chain(&draft.cc).chain(&draft.bcc).count();
        if recipients == 0 {
            return Err(AppError::invalid("add at least one recipient"));
        }
        let files = self.load_attachments(draft).await?;
        let reply = self.reply_for(row, draft)?;
        let previous = self.previous_draft(row, draft);
        let api = self.client_for(&row.id)?;
        // The same message retried after an unknown outcome reuses its key, so the API de-duplicates it.
        let mut h = std::collections::hash_map::DefaultHasher::new();
        format!("{:?}", (&draft.to, &draft.cc, &draft.bcc, &draft.subject, &draft.text, &draft.in_reply_to)).hash(&mut h);
        let fingerprint = format!("{}:{:x}", row.id, h.finish());
        let key = self.idem.lock().unwrap().get(&fingerprint).cloned().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let res = uops::send(&self.store, &api, row, draft, files, reply, &key, previous.as_ref().map(|(_, r)| r.as_str())).await;
        match res {
            Ok(()) => {
                self.idem.lock().unwrap().remove(&fingerprint);
                if let Some((local, _)) = previous {
                    let _ = self.store.delete_message_local(local);
                }
                if let Ok(Some(drafts)) = self.store.folder_by_role(&row.id, Role::Drafts) {
                    (self.events)(AppEvent::MessagesChanged(MessagesChangedEvent { account_id: row.id.clone(), folder_ids: vec![drafts.id.to_string()] }));
                }
                if let Some(w) = self.workers.lock().unwrap().get(&row.id) {
                    w.sync_now(); // pick up the copy in Sent
                }
                Ok(())
            }
            Err(e) => {
                if uops::outcome_unknown(&e) {
                    self.idem.lock().unwrap().insert(fingerprint, key);
                } else {
                    self.idem.lock().unwrap().remove(&fingerprint);
                }
                Err(self.on_api_error(&row.id, e))
            }
        }
    }

    // ---------------- attachments ----------------

    async fn attachment_bytes(&self, message_id: &str, attachment_id: &str) -> AppResult<(String, Vec<u8>)> {
        let mid = parse_id(message_id)?;
        let idx: usize = attachment_id.parse().map_err(|_| AppError::invalid("invalid attachment id"))?;
        self.ensure_body(mid).await?;
        let atts = self.store.attachments_of(mid, true)?;
        let a = atts.into_iter().find(|a| a.idx == idx).ok_or_else(|| AppError::not_found("attachment not found"))?;
        if let Some(d) = a.data.clone() {
            return Ok((a.filename, d));
        }
        let a_row = a.clone();
        let row = self.store.get_message_row(mid)?;
        if row.remote_id.is_some() {
            let acc = self.row_of(&row)?;
            let api = self.client_for(&row.account_id)?;
            let data = uops::attachment_data(&self.store, &api, &acc, &a_row).await.map_err(|e| self.on_api_error(&row.account_id, e))?;
            return Ok((a_row.filename, data));
        }
        let folder = self.store.get_folder(row.folder_id)?;
        let (mut s, _) = self.session_for(&row.account_id).await?;
        let raw = sync::fetch_raw(&mut s, &folder.path, row.uid).await;
        let _ = s.logout().await;
        let parsed = mime::parse_body(&raw?)?;
        let p = parsed.attachments.into_iter().find(|p| p.index == idx).ok_or_else(|| AppError::not_found("attachment not found on the server copy"))?;
        Ok((a.filename, p.data))
    }

    pub async fn save_attachment(&self, message_id: &str, attachment_id: &str, path: &str) -> AppResult<()> {
        let p = Path::new(path);
        if !p.is_absolute() || p.file_name().is_none() {
            return Err(AppError::invalid("destination must be an absolute file path"));
        }
        if !p.parent().is_some_and(Path::is_dir) {
            return Err(AppError::invalid("destination folder does not exist"));
        }
        let (_, data) = self.attachment_bytes(message_id, attachment_id).await?;
        tokio::fs::write(p, data).await?;
        Ok(())
    }

    /// Write the attachment into a private temp directory and return its path; the caller opens it.
    pub async fn prepare_open_attachment(&self, message_id: &str, attachment_id: &str) -> AppResult<PathBuf> {
        let (name, data) = self.attachment_bytes(message_id, attachment_id).await?;
        let safe = safe_filename(&name);
        if is_dangerous_extension(&safe) {
            return Err(AppError::invalid("this file type can run code, so it cannot be opened directly; save it instead"));
        }
        let dir = self.temp_dir.join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir_all(&dir).await?;
        let path = dir.join(safe);
        tokio::fs::write(&path, data).await?;
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filenames_are_made_safe() {
        let s = safe_filename("../../evil.txt");
        assert!(!s.contains('/') && !s.contains('\\') && !s.starts_with('.'), "{s}");
        assert_eq!(safe_filename("a<b>:c.txt"), "a_b__c.txt");
        assert_eq!(safe_filename("   "), "attachment");
        assert_eq!(safe_filename("NUL.txt"), "_NUL.txt");
        assert_eq!(safe_filename("com1"), "_com1");
        assert!(safe_filename(&"x".repeat(500)).len() <= 120);
    }

    #[test]
    fn dangerous_extensions() {
        assert!(is_dangerous_extension("Invoice.PDF.exe"));
        assert!(is_dangerous_extension("x.ps1"));
        assert!(is_dangerous_extension("x.LNK"));
        assert!(!is_dangerous_extension("report.pdf"));
        assert!(!is_dangerous_extension("photo.jpeg"));
    }

    #[test]
    fn config_validation() {
        let ok = ServerConfig {
            imap_host: "imap.example.org".into(), imap_port: 993, imap_security: Security::Tls,
            smtp_host: "smtp.example.org".into(), smtp_port: 465, smtp_security: Security::Tls, username: "a@example.org".into(),
        };
        assert!(validate_config("a@example.org", &ok).is_ok());
        let mut bad = ok.clone();
        bad.imap_host = "evil host;rm".into();
        assert!(validate_config("a@example.org", &bad).is_err());
        bad = ok.clone();
        bad.smtp_host = String::new();
        assert!(validate_config("a@example.org", &bad).is_err());
        bad = ok.clone();
        bad.imap_port = 0;
        assert!(validate_config("a@example.org", &bad).is_err());
        assert!(validate_config("nope", &ok).is_err());
    }
}

/// Validate a link the user confirmed in the UI: only http, https and mailto are ever opened.
pub fn validate_external_url(url: &str) -> AppResult<String> {
    if url.len() > 4096 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(AppError::invalid("invalid link"));
    }
    let parsed = reqwest::Url::parse(url).map_err(|_| AppError::invalid("invalid link"))?;
    match parsed.scheme() {
        "http" | "https" => {
            if parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() {
                return Err(AppError::invalid("invalid link"));
            }
        }
        "mailto" => {}
        _ => return Err(AppError::invalid("only http, https and mailto links can be opened")),
    }
    Ok(parsed.to_string())
}

#[cfg(test)]
mod url_tests {
    use super::*;
    #[test]
    fn external_url_validation() {
        assert!(validate_external_url("https://example.org/a?b=1").is_ok());
        assert!(validate_external_url("http://example.org").is_ok());
        assert!(validate_external_url("mailto:a@b.c").is_ok());
        assert!(validate_external_url("https://unlistd.xyz/register").is_ok());
        for bad in ["javascript:alert(1)", "file:///C:/Windows/System32/calc.exe", "data:text/html,x", "ms-msdt:/id", "https://user:pw@example.org/",
                    "https://exa mple.org", "calc.exe", "\\\\server\\share"] {
            assert!(validate_external_url(bad).is_err(), "{bad}");
        }
    }
}
