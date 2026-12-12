//! IPC contract types (docs/DESKTOP.md, v1). serde `camelCase`; TypeScript bindings are generated
//! by ts-rs into `apps/desktop/src/ipc/bindings/` when running `cargo test`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub type AccountId = String;
pub type FolderId = String;
pub type MessageId = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Provider {
    Gmail,
    Outlook,
    Yahoo,
    Icloud,
    Fastmail,
    Unlisted,
    Custom,
}

impl Provider {
    pub fn as_str(&self) -> &'static str {
        match self {
            Provider::Gmail => "gmail",
            Provider::Outlook => "outlook",
            Provider::Yahoo => "yahoo",
            Provider::Icloud => "icloud",
            Provider::Fastmail => "fastmail",
            Provider::Unlisted => "unlisted",
            Provider::Custom => "custom",
        }
    }
    pub fn parse(s: &str) -> Provider {
        match s {
            "gmail" => Provider::Gmail,
            "outlook" => Provider::Outlook,
            "yahoo" => Provider::Yahoo,
            "icloud" => Provider::Icloud,
            "fastmail" => Provider::Fastmail,
            "unlisted" => Provider::Unlisted,
            _ => Provider::Custom,
        }
    }
}

/// How an account talks to its server: IMAP/SMTP, or the unlisted HTTPS API (JMAP gateway).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum AccountType {
    Imap,
    Unlisted,
}

impl AccountType {
    pub fn as_str(&self) -> &'static str {
        match self {
            AccountType::Imap => "imap",
            AccountType::Unlisted => "unlisted",
        }
    }
    pub fn parse(s: &str) -> AccountType {
        if s == "unlisted" {
            AccountType::Unlisted
        } else {
            AccountType::Imap
        }
    }
}

/// How an account authenticates: stored password, OAuth 2.0 (Gmail/Outlook), or the unlisted API session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum AuthKind {
    Password,
    Oauth,
    Session,
}

impl AuthKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            AuthKind::Password => "password",
            AuthKind::Oauth => "oauth",
            AuthKind::Session => "session",
        }
    }
    pub fn parse(s: &str) -> AuthKind {
        match s {
            "oauth" => AuthKind::Oauth,
            "session" => AuthKind::Session,
            _ => AuthKind::Password,
        }
    }
}

/// OAuth providers the app can sign in with (see `oauth.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum OAuthProvider {
    Google,
    Microsoft,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AccountStatus {
    Ok,
    Syncing,
    Offline,
    AuthError,
    Error,
}

impl AccountStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            AccountStatus::Ok => "ok",
            AccountStatus::Syncing => "syncing",
            AccountStatus::Offline => "offline",
            AccountStatus::AuthError => "auth_error",
            AccountStatus::Error => "error",
        }
    }
    pub fn parse(s: &str) -> AccountStatus {
        match s {
            "syncing" => AccountStatus::Syncing,
            "offline" => AccountStatus::Offline,
            "auth_error" => AccountStatus::AuthError,
            "error" => AccountStatus::Error,
            _ => AccountStatus::Ok,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Account {
    pub id: AccountId,
    pub email: String,
    pub display_name: String,
    pub provider: Provider,
    pub color: String,
    pub status: AccountStatus,
    pub last_sync_at: Option<String>,
    pub auth: AuthKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Security {
    Tls,
    Starttls,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServerConfig {
    pub imap_host: String,
    pub imap_port: u16,
    pub imap_security: Security,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_security: Security,
    pub username: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum ConfigSource {
    Preset,
    Autoconfig,
    Ispdb,
    Guess,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiscoveredConfig {
    /// `unlisted` accounts sign in to the HTTPS API (`add_unlisted_account`); their IMAP config is empty.
    pub account_type: AccountType,
    pub config: ServerConfig,
    pub source: ConfigSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
    /// Set when the provider supports OAuth sign-in AND a client id is compiled in.
    pub oauth: Option<OAuthProvider>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum Role {
    Inbox,
    Sent,
    Drafts,
    Archive,
    Junk,
    Trash,
}

impl Role {
    pub fn as_str(&self) -> &'static str {
        match self {
            Role::Inbox => "inbox",
            Role::Sent => "sent",
            Role::Drafts => "drafts",
            Role::Archive => "archive",
            Role::Junk => "junk",
            Role::Trash => "trash",
        }
    }
    pub fn parse(s: &str) -> Option<Role> {
        Some(match s {
            "inbox" => Role::Inbox,
            "sent" => Role::Sent,
            "drafts" => Role::Drafts,
            "archive" => Role::Archive,
            "junk" => Role::Junk,
            "trash" => Role::Trash,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Folder {
    pub id: FolderId,
    pub account_id: AccountId,
    pub name: String,
    pub path: String,
    pub role: Option<Role>,
    pub unread: u32,
    pub total: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Address {
    pub name: Option<String>,
    pub email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessageSummary {
    pub id: MessageId,
    pub account_id: AccountId,
    pub folder_id: FolderId,
    pub thread_id: String,
    pub from: Vec<Address>,
    pub to: Vec<Address>,
    pub subject: String,
    pub snippet: String,
    pub date: String,
    pub unread: bool,
    pub starred: bool,
    pub has_attachments: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Attachment {
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    pub size: u32,
    pub inline: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessageDetail {
    #[serde(flatten)]
    #[ts(flatten)]
    pub summary: MessageSummary,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub reply_to: Vec<Address>,
    pub message_id_header: Option<String>,
    /// Sanitized HTML.
    pub html: Option<String>,
    pub text: Option<String>,
    pub remote_content_blocked: u32,
    pub remote_content_allowed: bool,
    pub attachments: Vec<Attachment>,
}

/// A new file picked from disk (`{ path }`) or an attachment of an existing message to keep or forward
/// (`{ messageId, attachmentId }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[ts(export)]
pub enum DraftAttachment {
    Existing {
        #[serde(rename = "messageId")]
        #[ts(rename = "messageId")]
        message_id: MessageId,
        #[serde(rename = "attachmentId")]
        #[ts(rename = "attachmentId")]
        attachment_id: String,
    },
    Path {
        path: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Draft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<MessageId>,
    pub account_id: AccountId,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub subject: String,
    pub html: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub in_reply_to: Option<MessageId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub forward_of: Option<MessageId>,
    pub attachments: Vec<DraftAttachment>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, concrete(T = MessageSummary))]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum UnifiedRole {
    Inbox,
    Sent,
    Drafts,
    Archive,
    Junk,
    Trash,
    Starred,
    Unread,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export)]
pub enum MailboxRef {
    Unified {
        role: UnifiedRole,
    },
    Folder {
        #[serde(rename = "folderId")]
        #[ts(rename = "folderId")]
        folder_id: FolderId,
    },
}

/// `{ role }` or `{ folderId }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[ts(export)]
pub enum MoveTarget {
    Role {
        role: Role,
    },
    Folder {
        #[serde(rename = "folderId")]
        #[ts(rename = "folderId")]
        folder_id: FolderId,
    },
}

// ---- events (Rust -> UI) ----

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AccountStatusEvent {
    pub account_id: AccountId,
    pub status: AccountStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncProgressEvent {
    pub account_id: AccountId,
    pub folder_id: FolderId,
    pub done: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessagesChangedEvent {
    pub account_id: AccountId,
    pub folder_ids: Vec<FolderId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NewMailEvent {
    pub account_id: AccountId,
    pub count: u32,
}

/// Internal event envelope; each variant maps to a Tauri event name (see `events.rs`).
#[derive(Debug, Clone)]
pub enum AppEvent {
    AccountStatus(AccountStatusEvent),
    SyncProgress(SyncProgressEvent),
    MessagesChanged(MessagesChangedEvent),
    NewMail(NewMailEvent),
    LinkRequested(LinkRequestedEvent),
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LinkRequestedEvent {
    pub url: String,
}
