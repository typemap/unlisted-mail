//! Local store: SQLite (bundled, FTS5) kept in memory and persisted as an encrypted snapshot.
//!
//! Why not SQLCipher: `bundled-sqlcipher` needs OpenSSL (vendored builds need nasm + a native-Windows
//! perl, neither present on a stock MSVC toolchain). Instead the whole database image is serialized,
//! sealed with XChaCha20-Poly1305 (key kept in Windows Credential Manager) and written atomically;
//! plaintext mail never touches the disk. Trade-off: the working set lives in RAM and a crash loses at
//! most the last flush interval (everything is re-syncable from the server).

use crate::error::{AppError, AppResult};
use crate::types::*;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, MAIN_DB};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

const MAGIC: &[u8; 6] = b"UMDB1\0";
const SCHEMA_VERSION: i32 = 3;

/// v1 -> v2 (unlisted accounts over JMAP): remote ids, account kind and JMAP sync state.
const MIGRATE_V1_TO_V2: &str = r#"
ALTER TABLE accounts ADD COLUMN kind TEXT NOT NULL DEFAULT 'imap';
ALTER TABLE accounts ADD COLUMN sync_json TEXT;
ALTER TABLE folders ADD COLUMN remote_id TEXT;
ALTER TABLE messages ADD COLUMN remote_id TEXT;
ALTER TABLE attachments ADD COLUMN blob_id TEXT;
ALTER TABLE outbox ADD COLUMN remote_id TEXT;
CREATE UNIQUE INDEX messages_remote ON messages(account_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE UNIQUE INDEX folders_remote ON folders(account_id, remote_id) WHERE remote_id IS NOT NULL;
"#;

/// v2 -> v3 (OAuth sign-in): how each account authenticates.
const MIGRATE_V2_TO_V3: &str = r#"
ALTER TABLE accounts ADD COLUMN auth TEXT NOT NULL DEFAULT 'password';
UPDATE accounts SET auth='session' WHERE kind='unlisted';
"#;

const SCHEMA: &str = r#"
CREATE TABLE accounts(
  id TEXT PRIMARY KEY, email TEXT NOT NULL, display_name TEXT NOT NULL, provider TEXT NOT NULL,
  color TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ok', last_sync_at INTEGER,
  config_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'imap', sync_json TEXT,
  auth TEXT NOT NULL DEFAULT 'password'
);
CREATE TABLE folders(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  path TEXT NOT NULL, name TEXT NOT NULL, role TEXT, uidvalidity INTEGER, highestmodseq INTEGER, floor_uid INTEGER NOT NULL DEFAULT 0, remote_id TEXT,
  UNIQUE(account_id, path)
);
CREATE TABLE messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  uid INTEGER NOT NULL, thread_id TEXT NOT NULL, message_id_hdr TEXT, in_reply_to TEXT, refs_json TEXT NOT NULL DEFAULT '[]',
  from_json TEXT NOT NULL, to_json TEXT NOT NULL, cc_json TEXT NOT NULL, bcc_json TEXT NOT NULL, reply_to_json TEXT NOT NULL,
  subject TEXT NOT NULL, snippet TEXT NOT NULL DEFAULT '', date INTEGER NOT NULL,
  unread INTEGER NOT NULL, starred INTEGER NOT NULL, has_att INTEGER NOT NULL, size INTEGER NOT NULL DEFAULT 0,
  body_fetched INTEGER NOT NULL DEFAULT 0, body_text TEXT, body_html TEXT,
  remote_allowed INTEGER NOT NULL DEFAULT 0, subject_norm TEXT NOT NULL DEFAULT '', remote_id TEXT,
  UNIQUE(folder_id, uid)
);
CREATE INDEX messages_folder_date ON messages(folder_id, date DESC, id DESC);
CREATE INDEX messages_date ON messages(date DESC, id DESC);
CREATE INDEX messages_msgid ON messages(account_id, message_id_hdr);
CREATE INDEX messages_subj ON messages(account_id, subject_norm);
CREATE TABLE attachments(
  id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  inline INTEGER NOT NULL, content_id TEXT, data BLOB, blob_id TEXT,
  UNIQUE(message_id, idx)
);
CREATE TABLE outbox(
  id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, folder_id INTEGER NOT NULL, uid INTEGER NOT NULL,
  op TEXT NOT NULL, arg TEXT, remote_id TEXT
);
CREATE UNIQUE INDEX messages_remote ON messages(account_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE UNIQUE INDEX folders_remote ON folders(account_id, remote_id) WHERE remote_id IS NOT NULL;
CREATE VIRTUAL TABLE fts USING fts5(subject, sender, recipients, body, tokenize='unicode61 remove_diacritics 2');
"#;

pub struct Store {
    conn: Mutex<Connection>,
    path: Option<PathBuf>,
    key: [u8; 32],
    dirty: AtomicBool,
}

#[derive(Debug, Clone)]
pub struct AccountRow {
    pub id: AccountId,
    pub email: String,
    pub display_name: String,
    pub provider: Provider,
    pub color: String,
    pub status: AccountStatus,
    pub last_sync_at: Option<i64>,
    pub config: ServerConfig,
    pub kind: AccountType,
    pub auth: AuthKind,
}

#[derive(Debug, Clone)]
pub struct FolderRow {
    pub id: i64,
    pub account_id: AccountId,
    pub path: String,
    pub name: String,
    pub role: Option<Role>,
    pub uidvalidity: Option<u32>,
    pub highestmodseq: Option<u64>,
    /// Lowest UID this client holds (older mail is outside the sync window).
    pub floor_uid: u32,
    /// JMAP mailbox id (unlisted accounts).
    pub remote_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewMessage {
    pub account_id: AccountId,
    pub folder_id: i64,
    pub uid: u32,
    pub thread_id: String,
    pub message_id_hdr: Option<String>,
    pub in_reply_to: Option<String>,
    pub refs: Vec<String>,
    pub from: Vec<Address>,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub reply_to: Vec<Address>,
    pub subject: String,
    pub date: i64,
    pub unread: bool,
    pub starred: bool,
    pub has_att: bool,
    pub size: u32,
}


/// A JMAP email as stored for an unlisted account (the list-row subset; bodies come later).
#[derive(Debug, Clone)]
pub struct JmapMessage {
    pub account_id: AccountId,
    pub folder_id: i64,
    pub remote_id: String,
    pub thread_id: String,
    pub message_id_hdr: Option<String>,
    pub in_reply_to: Option<String>,
    pub refs: Vec<String>,
    pub from: Vec<Address>,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub reply_to: Vec<Address>,
    pub subject: String,
    pub snippet: String,
    pub date: i64,
    pub unread: bool,
    pub starred: bool,
    pub has_att: bool,
    pub size: u32,
}

#[derive(Debug, Clone, Copy)]
pub struct UpsertOutcome {
    pub id: i64,
    pub is_new: bool,
    pub changed: bool,
}

#[derive(Debug, Clone)]
pub struct MessageRow {
    pub id: i64,
    pub account_id: AccountId,
    pub folder_id: i64,
    pub uid: u32,
    pub message_id_hdr: Option<String>,
    pub refs: Vec<String>,
    pub body_fetched: bool,
    pub body_text: Option<String>,
    pub body_html: Option<String>,
    pub remote_allowed: bool,
    /// JMAP email id (unlisted accounts).
    pub remote_id: Option<String>,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub reply_to: Vec<Address>,
    pub summary: MessageSummary,
}

#[derive(Debug, Clone)]
pub struct AttachmentRow {
    pub id: i64,
    pub idx: usize,
    pub filename: String,
    pub mime: String,
    pub size: u32,
    pub inline: bool,
    pub content_id: Option<String>,
    pub data: Option<Vec<u8>>,
    /// JMAP blob id (unlisted accounts), used for on-demand download.
    pub blob_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutboxKind {
    SetSeen(bool),
    SetFlagged(bool),
    /// Move to the folder path.
    Move(String),
    /// Move to the Trash path, or delete permanently if `None`.
    Delete(Option<String>),
}

#[derive(Debug, Clone)]
pub struct OutboxOp {
    pub id: i64,
    pub account_id: AccountId,
    pub folder_id: i64,
    pub uid: u32,
    pub kind: OutboxKind,
    /// JMAP email id (unlisted accounts).
    pub remote_id: Option<String>,
}

fn to_json<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "[]".into())
}
fn from_json<T: serde::de::DeserializeOwned + Default>(s: &str) -> T {
    serde_json::from_str(s).unwrap_or_default()
}

pub fn iso(ts: i64) -> String {
    chrono::DateTime::from_timestamp(ts, 0)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn encrypt(key: &[u8; 32], plain: &[u8]) -> AppResult<Vec<u8>> {
    use rand::RngCore;
    let mut nonce = [0u8; 24];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    let ct = cipher
        .encrypt(XNonce::from_slice(&nonce), plain)
        .map_err(|_| AppError::storage("encryption failed"))?;
    let mut out = Vec::with_capacity(MAGIC.len() + 24 + ct.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn decrypt(key: &[u8; 32], data: &[u8]) -> AppResult<Vec<u8>> {
    if data.len() < MAGIC.len() + 24 || &data[..MAGIC.len()] != MAGIC {
        return Err(AppError::storage("local store has an unknown format"));
    }
    let nonce = &data[MAGIC.len()..MAGIC.len() + 24];
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .decrypt(XNonce::from_slice(nonce), &data[MAGIC.len() + 24..])
        .map_err(|_| AppError::storage("local store could not be decrypted (wrong key or corrupt file)"))
}

fn fmt_addrs(l: &[Address]) -> String {
    l.iter()
        .map(|a| format!("{} {}", a.name.clone().unwrap_or_default(), a.email))
        .collect::<Vec<_>>()
        .join(" ")
}

impl Store {
    fn init(conn: &Connection) -> AppResult<()> {
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA journal_mode = MEMORY;")?;
        Ok(())
    }

    pub fn open_in_memory(key: [u8; 32]) -> AppResult<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(&conn)?;
        conn.execute_batch(SCHEMA)?;
        conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        Ok(Self { conn: Mutex::new(conn), path: None, key, dirty: AtomicBool::new(false) })
    }

    /// Open (or create) the encrypted snapshot at `path`.
    pub fn open(path: &Path, key: [u8; 32]) -> AppResult<Self> {
        let mut store = Self::open_in_memory(key)?;
        store.path = Some(path.to_path_buf());
        if path.exists() {
            let sealed = std::fs::read(path)?;
            let plain = decrypt(&key, &sealed)?;
            let mut conn = Connection::open_in_memory()?;
            let mut cur = std::io::Cursor::new(plain.as_slice());
            conn.deserialize_read_exact(MAIN_DB, &mut cur, plain.len(), false)?;
            Self::init(&conn)?;
            let v: i32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
            if v == 1 || v == 2 {
                if v == 1 {
                    conn.execute_batch(MIGRATE_V1_TO_V2)?;
                }
                conn.execute_batch(MIGRATE_V2_TO_V3)?;
                conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
                store.dirty.store(true, Ordering::SeqCst);
            } else if v != SCHEMA_VERSION {
                return Err(AppError::storage(format!("unsupported local store version {v}")));
            }
            store.conn = Mutex::new(conn);
        } else {
            store.dirty.store(true, Ordering::SeqCst);
            store.flush()?;
        }
        Ok(store)
    }

    /// Write the encrypted snapshot if anything changed since the last flush.
    pub fn flush(&self) -> AppResult<()> {
        let Some(path) = &self.path else { return Ok(()) };
        if !self.dirty.swap(false, Ordering::SeqCst) {
            return Ok(());
        }
        let plain = {
            let conn = self.conn.lock().unwrap();
            conn.serialize(MAIN_DB)?.to_vec()
        };
        let sealed = encrypt(&self.key, &plain)?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, sealed)?;
        if let Err(e) = std::fs::rename(&tmp, path) {
            self.dirty.store(true, Ordering::SeqCst);
            return Err(e.into());
        }
        Ok(())
    }

    fn with<R>(&self, f: impl FnOnce(&Connection) -> AppResult<R>) -> AppResult<R> {
        let conn = self.conn.lock().unwrap();
        let r = f(&conn);
        self.dirty.store(true, Ordering::SeqCst);
        r
    }

    fn read<R>(&self, f: impl FnOnce(&Connection) -> AppResult<R>) -> AppResult<R> {
        let conn = self.conn.lock().unwrap();
        f(&conn)
    }

    // ---------------- accounts ----------------

    pub fn insert_account(&self, a: &AccountRow) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO accounts(id,email,display_name,provider,color,status,last_sync_at,config_json,created_at,kind,auth)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                params![
                    a.id,
                    a.email,
                    a.display_name,
                    a.provider.as_str(),
                    a.color,
                    a.status.as_str(),
                    a.last_sync_at,
                    to_json(&a.config),
                    chrono::Utc::now().timestamp(),
                    a.kind.as_str(),
                    a.auth.as_str()
                ],
            )?;
            Ok(())
        })
    }

    fn account_from_row(r: &rusqlite::Row) -> rusqlite::Result<AccountRow> {
        let cfg: String = r.get(7)?;
        Ok(AccountRow {
            id: r.get(0)?,
            email: r.get(1)?,
            display_name: r.get(2)?,
            provider: Provider::parse(&r.get::<_, String>(3)?),
            color: r.get(4)?,
            status: AccountStatus::parse(&r.get::<_, String>(5)?),
            last_sync_at: r.get(6)?,
            config: serde_json::from_str(&cfg).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(e))
            })?,
            kind: AccountType::parse(&r.get::<_, String>(8)?),
            auth: AuthKind::parse(&r.get::<_, String>(9)?),
        })
    }

    pub fn list_account_rows(&self) -> AppResult<Vec<AccountRow>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT id,email,display_name,provider,color,status,last_sync_at,config_json,kind,auth FROM accounts ORDER BY created_at, id",
            )?;
            let rows = st.query_map([], Self::account_from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn get_account_row(&self, id: &str) -> AppResult<AccountRow> {
        self.read(|c| {
            c.query_row(
                "SELECT id,email,display_name,provider,color,status,last_sync_at,config_json,kind,auth FROM accounts WHERE id=?",
                [id],
                Self::account_from_row,
            )
            .optional()?
            .ok_or_else(|| AppError::not_found("account not found"))
        })
    }

    pub fn account_view(row: &AccountRow) -> Account {
        Account {
            id: row.id.clone(),
            email: row.email.clone(),
            display_name: row.display_name.clone(),
            provider: row.provider,
            color: row.color.clone(),
            status: row.status,
            last_sync_at: row.last_sync_at.map(iso),
            auth: row.auth,
        }
    }

    pub fn set_account_status(&self, id: &str, status: AccountStatus) -> AppResult<()> {
        self.with(|c| {
            c.execute("UPDATE accounts SET status=? WHERE id=?", params![status.as_str(), id])?;
            Ok(())
        })
    }

    pub fn touch_last_sync(&self, id: &str) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                "UPDATE accounts SET last_sync_at=? WHERE id=?",
                params![chrono::Utc::now().timestamp(), id],
            )?;
            Ok(())
        })
    }

    pub fn delete_account(&self, id: &str) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM fts WHERE rowid IN (SELECT id FROM messages WHERE account_id=?)", [id])?;
            c.execute("DELETE FROM outbox WHERE account_id=?", [id])?;
            c.execute("DELETE FROM accounts WHERE id=?", [id])?; // cascades folders, messages, attachments
            Ok(())
        })
    }

    // ---------------- folders ----------------

    pub fn upsert_folder(&self, account_id: &str, path: &str, name: &str, role: Option<Role>) -> AppResult<i64> {
        self.with(|c| {
            c.execute(
                "INSERT INTO folders(account_id,path,name,role) VALUES(?,?,?,?)
                 ON CONFLICT(account_id,path) DO UPDATE SET name=excluded.name, role=excluded.role",
                params![account_id, path, name, role.map(|r| r.as_str())],
            )?;
            Ok(c.query_row(
                "SELECT id FROM folders WHERE account_id=? AND path=?",
                params![account_id, path],
                |r| r.get(0),
            )?)
        })
    }

    /// Remove folders that disappeared on the server.
    pub fn retain_folders(&self, account_id: &str, keep_paths: &[String]) -> AppResult<()> {
        self.with(|c| {
            let existing: Vec<(i64, String)> = {
                let mut st = c.prepare("SELECT id, path FROM folders WHERE account_id=?")?;
                let rows = st
                    .query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            for (id, path) in existing {
                if !keep_paths.contains(&path) {
                    c.execute("DELETE FROM fts WHERE rowid IN (SELECT id FROM messages WHERE folder_id=?)", [id])?;
                    c.execute("DELETE FROM folders WHERE id=?", [id])?;
                }
            }
            Ok(())
        })
    }

    fn folder_from_row(r: &rusqlite::Row) -> rusqlite::Result<FolderRow> {
        Ok(FolderRow {
            id: r.get(0)?,
            account_id: r.get(1)?,
            path: r.get(2)?,
            name: r.get(3)?,
            role: r.get::<_, Option<String>>(4)?.and_then(|s| Role::parse(&s)),
            uidvalidity: r.get(5)?,
            highestmodseq: r.get::<_, Option<i64>>(6)?.map(|v| v as u64),
            floor_uid: r.get(7)?,
            remote_id: r.get(8)?,
        })
    }

    pub fn get_folder(&self, id: i64) -> AppResult<FolderRow> {
        self.read(|c| {
            c.query_row(
                "SELECT id,account_id,path,name,role,uidvalidity,highestmodseq,floor_uid,remote_id FROM folders WHERE id=?",
                [id],
                Self::folder_from_row,
            )
            .optional()?
            .ok_or_else(|| AppError::not_found("folder not found"))
        })
    }

    pub fn folder_rows(&self, account_id: &str) -> AppResult<Vec<FolderRow>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT id,account_id,path,name,role,uidvalidity,highestmodseq,floor_uid,remote_id FROM folders WHERE account_id=? ORDER BY id",
            )?;
            let rows = st.query_map([account_id], Self::folder_from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn folder_by_role(&self, account_id: &str, role: Role) -> AppResult<Option<FolderRow>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT id,account_id,path,name,role,uidvalidity,highestmodseq,floor_uid,remote_id FROM folders WHERE account_id=? AND role=? ORDER BY id LIMIT 1",
                params![account_id, role.as_str()],
                Self::folder_from_row,
            )
            .optional()?)
        })
    }

    pub fn list_folders(&self, account_id: Option<&str>) -> AppResult<Vec<Folder>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT f.id, f.account_id, f.name, f.path, f.role,
                   (SELECT COUNT(*) FROM messages m WHERE m.folder_id=f.id AND m.unread=1),
                   (SELECT COUNT(*) FROM messages m WHERE m.folder_id=f.id)
                 FROM folders f WHERE (?1 IS NULL OR f.account_id=?1) ORDER BY f.account_id, f.id",
            )?;
            let rows = st
                .query_map([account_id], |r| {
                    Ok(Folder {
                        id: r.get::<_, i64>(0)?.to_string(),
                        account_id: r.get(1)?,
                        name: r.get(2)?,
                        path: r.get(3)?,
                        role: r.get::<_, Option<String>>(4)?.and_then(|s| Role::parse(&s)),
                        unread: r.get(5)?,
                        total: r.get(6)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn set_folder_state(&self, id: i64, uidvalidity: Option<u32>, modseq: Option<u64>, floor_uid: u32) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                "UPDATE folders SET uidvalidity=?, highestmodseq=?, floor_uid=? WHERE id=?",
                params![uidvalidity, modseq.map(|m| m as i64), floor_uid, id],
            )?;
            Ok(())
        })
    }

    // ---------------- messages ----------------

    pub fn insert_message(&self, m: &NewMessage) -> AppResult<i64> {
        self.with(|c| {
            c.execute(
                "INSERT INTO messages(account_id,folder_id,uid,thread_id,message_id_hdr,in_reply_to,refs_json,from_json,to_json,cc_json,bcc_json,reply_to_json,subject,date,unread,starred,has_att,size)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                 ON CONFLICT(folder_id,uid) DO UPDATE SET unread=excluded.unread, starred=excluded.starred",
                params![
                    m.account_id,
                    m.folder_id,
                    m.uid,
                    m.thread_id,
                    m.message_id_hdr,
                    m.in_reply_to,
                    to_json(&m.refs),
                    to_json(&m.from),
                    to_json(&m.to),
                    to_json(&m.cc),
                    to_json(&m.bcc),
                    to_json(&m.reply_to),
                    m.subject,
                    m.date,
                    m.unread,
                    m.starred,
                    m.has_att,
                    m.size
                ],
            )?;
            let id: i64 = c.query_row(
                "SELECT id FROM messages WHERE folder_id=? AND uid=?",
                params![m.folder_id, m.uid],
                |r| r.get(0),
            )?;
            c.execute("UPDATE messages SET subject_norm=? WHERE id=?", params![crate::mime::normalize_subject(&m.subject), id])?;
            c.execute("DELETE FROM fts WHERE rowid=?", [id])?;
            let rcpt: Vec<Address> = m.to.iter().chain(&m.cc).cloned().collect();
            c.execute(
                "INSERT INTO fts(rowid,subject,sender,recipients,body) VALUES(?,?,?,?,?)",
                params![id, m.subject, fmt_addrs(&m.from), fmt_addrs(&rcpt), ""],
            )?;
            Ok(id)
        })
    }

    pub fn local_uids(&self, folder_id: i64) -> AppResult<Vec<u32>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT uid FROM messages WHERE folder_id=?")?;
            let rows = st.query_map([folder_id], |r| r.get(0))?.collect::<Result<Vec<u32>, _>>()?;
            Ok(rows)
        })
    }

    pub fn delete_by_uids(&self, folder_id: i64, uids: &[u32]) -> AppResult<()> {
        self.with(|c| {
            for uid in uids {
                c.execute(
                    "DELETE FROM fts WHERE rowid IN (SELECT id FROM messages WHERE folder_id=? AND uid=?)",
                    params![folder_id, uid],
                )?;
                c.execute("DELETE FROM messages WHERE folder_id=? AND uid=?", params![folder_id, uid])?;
            }
            Ok(())
        })
    }

    pub fn clear_folder(&self, folder_id: i64) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM fts WHERE rowid IN (SELECT id FROM messages WHERE folder_id=?)", [folder_id])?;
            c.execute("DELETE FROM messages WHERE folder_id=?", [folder_id])?;
            c.execute("DELETE FROM outbox WHERE folder_id=?", [folder_id])?;
            Ok(())
        })
    }

    /// Apply flags reported by the server. Returns true when something changed.
    pub fn apply_server_flags(&self, folder_id: i64, uid: u32, unread: bool, starred: bool) -> AppResult<bool> {
        self.with(|c| {
            let n = c.execute(
                "UPDATE messages SET unread=?, starred=? WHERE folder_id=? AND uid=? AND (unread<>? OR starred<>?)",
                params![unread, starred, folder_id, uid, unread, starred],
            )?;
            Ok(n > 0)
        })
    }

    pub fn set_flags_local(&self, ids: &[i64], unread: Option<bool>, starred: Option<bool>) -> AppResult<()> {
        self.with(|c| {
            for id in ids {
                if let Some(u) = unread {
                    c.execute("UPDATE messages SET unread=? WHERE id=?", params![u, id])?;
                }
                if let Some(s) = starred {
                    c.execute("UPDATE messages SET starred=? WHERE id=?", params![s, id])?;
                }
            }
            Ok(())
        })
    }

    pub fn delete_message_local(&self, id: i64) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM fts WHERE rowid=?", [id])?;
            c.execute("DELETE FROM messages WHERE id=?", [id])?;
            Ok(())
        })
    }

    const SUMMARY_COLS: &'static str =
        "m.id, m.account_id, m.folder_id, m.thread_id, m.from_json, m.to_json, m.subject, m.snippet, m.date, m.unread, m.starred, m.has_att";

    fn summary_from_row(r: &rusqlite::Row) -> rusqlite::Result<(MessageSummary, i64)> {
        let date: i64 = r.get(8)?;
        Ok((
            MessageSummary {
                id: r.get::<_, i64>(0)?.to_string(),
                account_id: r.get(1)?,
                folder_id: r.get::<_, i64>(2)?.to_string(),
                thread_id: r.get(3)?,
                from: from_json(&r.get::<_, String>(4)?),
                to: from_json(&r.get::<_, String>(5)?),
                subject: r.get(6)?,
                snippet: r.get(7)?,
                date: iso(date),
                unread: r.get(9)?,
                starred: r.get(10)?,
                has_attachments: r.get(11)?,
            },
            date,
        ))
    }

    pub fn list_messages(
        &self,
        mailbox: &MailboxRef,
        cursor: Option<&str>,
        limit: u32,
    ) -> AppResult<Page<MessageSummary>> {
        let limit = limit.clamp(1, 200) as i64;
        let mut conds: Vec<String> = vec![];
        let mut args: Vec<Value> = vec![];
        match mailbox {
            MailboxRef::Folder { folder_id } => {
                let id: i64 = folder_id.parse().map_err(|_| AppError::invalid("bad folder id"))?;
                conds.push("m.folder_id=?".into());
                args.push(Value::Integer(id));
            }
            MailboxRef::Unified { role } => match role {
                UnifiedRole::Starred => {
                    conds.push("m.starred=1 AND COALESCE(f.role,'') NOT IN ('trash','junk')".into())
                }
                UnifiedRole::Unread => conds.push(
                    "m.unread=1 AND COALESCE(f.role,'') NOT IN ('trash','junk','drafts','sent')".into(),
                ),
                other => {
                    let r = match other {
                        UnifiedRole::Inbox => "inbox",
                        UnifiedRole::Sent => "sent",
                        UnifiedRole::Drafts => "drafts",
                        UnifiedRole::Archive => "archive",
                        UnifiedRole::Junk => "junk",
                        _ => "trash",
                    };
                    conds.push("f.role=?".into());
                    args.push(Value::Text(r.into()));
                }
            },
        }
        if let Some(cur) = cursor {
            let (d, i) = cur.split_once(':').ok_or_else(|| AppError::invalid("bad cursor"))?;
            let d: i64 = d.parse().map_err(|_| AppError::invalid("bad cursor"))?;
            let i: i64 = i.parse().map_err(|_| AppError::invalid("bad cursor"))?;
            conds.push("(m.date < ? OR (m.date = ? AND m.id < ?))".into());
            args.extend([Value::Integer(d), Value::Integer(d), Value::Integer(i)]);
        }
        let sql = format!(
            "SELECT {} FROM messages m JOIN folders f ON f.id=m.folder_id WHERE {} ORDER BY m.date DESC, m.id DESC LIMIT {}",
            Self::SUMMARY_COLS,
            conds.join(" AND "),
            limit + 1
        );
        self.read(|c| {
            let mut st = c.prepare(&sql)?;
            let mut rows = st
                .query_map(params_from_iter(args.iter()), Self::summary_from_row)?
                .collect::<Result<Vec<_>, _>>()?;
            let mut next_cursor = None;
            if rows.len() as i64 > limit {
                rows.truncate(limit as usize);
                if let Some((s, d)) = rows.last() {
                    next_cursor = Some(format!("{}:{}", d, s.id));
                }
            }
            Ok(Page { items: rows.into_iter().map(|(s, _)| s).collect(), next_cursor })
        })
    }

    pub fn get_message_row(&self, id: i64) -> AppResult<MessageRow> {
        self.read(|c| {
            c.query_row(
                &format!(
                    "SELECT {}, m.uid, m.message_id_hdr, m.refs_json, m.body_fetched, m.body_text, m.body_html, m.cc_json, m.bcc_json, m.reply_to_json, m.remote_allowed, m.remote_id
                     FROM messages m WHERE m.id=?",
                    Self::SUMMARY_COLS
                ),
                [id],
                |r| {
                    let (summary, _) = Self::summary_from_row(r)?;
                    Ok(MessageRow {
                        id: r.get(0)?,
                        account_id: r.get(1)?,
                        folder_id: r.get(2)?,
                        uid: r.get(12)?,
                        message_id_hdr: r.get(13)?,
                        refs: from_json(&r.get::<_, String>(14)?),
                        body_fetched: r.get(15)?,
                        body_text: r.get(16)?,
                        body_html: r.get(17)?,
                        remote_allowed: r.get(21)?,
                        remote_id: r.get(22)?,
                        cc: from_json(&r.get::<_, String>(18)?),
                        bcc: from_json(&r.get::<_, String>(19)?),
                        reply_to: from_json(&r.get::<_, String>(20)?),
                        summary,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| AppError::not_found("message not found"))
        })
    }

    pub fn find_by_message_id(&self, account_id: &str, folder_id: i64, message_id: &str) -> AppResult<Option<i64>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT id FROM messages WHERE account_id=? AND folder_id=? AND message_id_hdr=? ORDER BY id DESC LIMIT 1",
                params![account_id, folder_id, message_id],
                |r| r.get(0),
            )
            .optional()?)
        })
    }

    pub fn store_body(
        &self,
        id: i64,
        text: Option<&str>,
        html: Option<&str>,
        snippet: &str,
        attachments: &[AttachmentRow],
    ) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                "UPDATE messages SET body_fetched=1, body_text=?, body_html=?, snippet=?, has_att=CASE WHEN ? THEN 1 ELSE has_att END WHERE id=?",
                params![text, html, snippet, attachments.iter().any(|a| !a.inline), id],
            )?;
            c.execute("DELETE FROM attachments WHERE message_id=?", [id])?;
            for a in attachments {
                c.execute(
                    "INSERT INTO attachments(message_id,idx,filename,mime,size,inline,content_id,data,blob_id) VALUES(?,?,?,?,?,?,?,?,?)",
                    params![id, a.idx as i64, a.filename, a.mime, a.size, a.inline, a.content_id, a.data, a.blob_id],
                )?;
            }
            let (subject, from_j, to_j): (String, String, String) = c.query_row(
                "SELECT subject, from_json, to_json FROM messages WHERE id=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            let from: Vec<Address> = from_json(&from_j);
            let to: Vec<Address> = from_json(&to_j);
            let body = text.map(str::to_string).unwrap_or_else(|| {
                html.map(|h| ammonia::Builder::empty().clean(h).to_string()).unwrap_or_default()
            });
            c.execute("DELETE FROM fts WHERE rowid=?", [id])?;
            c.execute(
                "INSERT INTO fts(rowid,subject,sender,recipients,body) VALUES(?,?,?,?,?)",
                params![id, subject, fmt_addrs(&from), fmt_addrs(&to), body],
            )?;
            Ok(())
        })
    }

    pub fn attachments_of(&self, message_id: i64, with_data: bool) -> AppResult<Vec<AttachmentRow>> {
        self.read(|c| {
            let sql = if with_data {
                "SELECT id,idx,filename,mime,size,inline,content_id,data,blob_id FROM attachments WHERE message_id=? ORDER BY idx"
            } else {
                "SELECT id,idx,filename,mime,size,inline,content_id,NULL,blob_id FROM attachments WHERE message_id=? ORDER BY idx"
            };
            let mut st = c.prepare(sql)?;
            let rows = st
                .query_map([message_id], |r| {
                    Ok(AttachmentRow {
                        id: r.get(0)?,
                        idx: r.get::<_, i64>(1)? as usize,
                        filename: r.get(2)?,
                        mime: r.get(3)?,
                        size: r.get(4)?,
                        inline: r.get(5)?,
                        content_id: r.get(6)?,
                        data: r.get(7)?,
                        blob_id: r.get(8)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Newest messages of a folder whose body has not been fetched.
    pub fn uids_without_body(&self, folder_id: i64, limit: u32) -> AppResult<Vec<u32>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT uid FROM messages WHERE folder_id=? AND body_fetched=0 ORDER BY date DESC, id DESC LIMIT ?",
            )?;
            let rows = st.query_map(params![folder_id, limit], |r| r.get(0))?.collect::<Result<Vec<u32>, _>>()?;
            Ok(rows)
        })
    }

    pub fn message_id_for_uid(&self, folder_id: i64, uid: u32) -> AppResult<Option<i64>> {
        self.read(|c| {
            Ok(c.query_row("SELECT id FROM messages WHERE folder_id=? AND uid=?", params![folder_id, uid], |r| r.get(0))
                .optional()?)
        })
    }

    pub fn set_remote_allowed(&self, id: i64) -> AppResult<()> {
        self.with(|c| {
            c.execute("UPDATE messages SET remote_allowed=1 WHERE id=?", [id])?;
            Ok(())
        })
    }

    pub fn update_account_settings(&self, id: &str, display_name: &str, config: &ServerConfig) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                "UPDATE accounts SET display_name=?, config_json=? WHERE id=?",
                params![display_name, to_json(config), id],
            )?;
            Ok(())
        })
    }

    /// All messages of a conversation (any folder of the same account), oldest first.
    /// `thread_id` is a References root / Message-ID, or `subj:<account>:<normalized subject>`.
    pub fn list_thread(&self, thread_id: &str) -> AppResult<Vec<MessageSummary>> {
        self.read(|c| {
            let rows = if let Some(rest) = thread_id.strip_prefix("subj:") {
                let (account, norm) = rest.split_once(':').ok_or_else(|| AppError::invalid("bad thread id"))?;
                let mut st = c.prepare(&format!(
                    "SELECT {} FROM messages m WHERE m.account_id=?1 AND m.subject_norm=?2 ORDER BY m.date ASC, m.id ASC LIMIT 500",
                    Self::SUMMARY_COLS
                ))?;
                let r = st.query_map(params![account, norm], Self::summary_from_row)?.collect::<Result<Vec<_>, _>>()?;
                r
            } else {
                let mut st = c.prepare(&format!(
                    "SELECT {} FROM messages m WHERE m.thread_id=?1 OR m.message_id_hdr=?1 ORDER BY m.date ASC, m.id ASC LIMIT 500",
                    Self::SUMMARY_COLS
                ))?;
                let r = st.query_map(params![thread_id], Self::summary_from_row)?.collect::<Result<Vec<_>, _>>()?;
                r
            };
            Ok(rows.into_iter().map(|(s, _)| s).collect())
        })
    }

    // ---------------- unlisted accounts (JMAP) ----------------

    pub fn account_sync_json(&self, id: &str) -> AppResult<Option<String>> {
        self.read(|c| {
            Ok(c.query_row("SELECT sync_json FROM accounts WHERE id=?", [id], |r| r.get::<_, Option<String>>(0))
                .optional()?
                .flatten())
        })
    }

    pub fn set_account_sync_json(&self, id: &str, value: Option<&str>) -> AppResult<()> {
        self.with(|c| {
            c.execute("UPDATE accounts SET sync_json=? WHERE id=?", params![value, id])?;
            Ok(())
        })
    }

    /// Insert or update a folder that mirrors a JMAP mailbox (matched by `remote_id`).
    pub fn upsert_folder_remote(&self, account_id: &str, remote_id: &str, path: &str, name: &str, role: Option<Role>) -> AppResult<i64> {
        self.with(|c| {
            let existing: Option<i64> = c
                .query_row("SELECT id FROM folders WHERE account_id=? AND remote_id=?", params![account_id, remote_id], |r| r.get(0))
                .optional()?;
            let self_id = existing.unwrap_or(-1);
            let clash: i64 = c.query_row(
                "SELECT COUNT(*) FROM folders WHERE account_id=? AND path=? AND id<>?",
                params![account_id, path, self_id],
                |r| r.get(0),
            )?;
            let path = if clash > 0 { format!("{path} [{remote_id}]") } else { path.to_string() };
            match existing {
                Some(id) => {
                    c.execute(
                        "UPDATE folders SET path=?, name=?, role=? WHERE id=?",
                        params![path, name, role.map(|r| r.as_str()), id],
                    )?;
                    Ok(id)
                }
                None => {
                    c.execute(
                        "INSERT INTO folders(account_id,path,name,role,remote_id) VALUES(?,?,?,?,?)",
                        params![account_id, path, name, role.map(|r| r.as_str()), remote_id],
                    )?;
                    Ok(c.last_insert_rowid())
                }
            }
        })
    }

    /// Remove JMAP folders that no longer exist on the server.
    pub fn retain_folders_remote(&self, account_id: &str, keep_remote_ids: &[String]) -> AppResult<()> {
        self.with(|c| {
            let existing: Vec<(i64, String)> = {
                let mut st = c.prepare("SELECT id, remote_id FROM folders WHERE account_id=? AND remote_id IS NOT NULL")?;
                let rows = st.query_map([account_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
                rows
            };
            for (id, rid) in existing {
                if !keep_remote_ids.contains(&rid) {
                    c.execute("DELETE FROM fts WHERE rowid IN (SELECT id FROM messages WHERE folder_id=?)", [id])?;
                    c.execute("DELETE FROM folders WHERE id=?", [id])?;
                }
            }
            Ok(())
        })
    }

    /// mailbox id -> local folder id.
    pub fn folder_remote_map(&self, account_id: &str) -> AppResult<std::collections::HashMap<String, i64>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT remote_id, id FROM folders WHERE account_id=? AND remote_id IS NOT NULL ORDER BY id")?;
            let rows = st.query_map([account_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows.into_iter().collect())
        })
    }

    /// Insert a JMAP email, or update the existing row (same account + email id). `apply_flags` is false
    /// for messages that have unsent local changes, so the server copy does not overwrite them.
    pub fn upsert_jmap_message(&self, m: &JmapMessage, apply_flags: bool) -> AppResult<UpsertOutcome> {
        self.with(|c| {
            let next_uid = |folder: i64| -> rusqlite::Result<i64> {
                c.query_row("SELECT COALESCE(MAX(uid),0)+1 FROM messages WHERE folder_id=?", [folder], |r| r.get(0))
            };
            let existing: Option<(i64, i64, bool, bool, bool, bool)> = c
                .query_row(
                    "SELECT id,folder_id,unread,starred,has_att,body_fetched FROM messages WHERE account_id=? AND remote_id=?",
                    params![m.account_id, m.remote_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )
                .optional()?;
            let norm = crate::mime::normalize_subject(&m.subject);
            match existing {
                None => {
                    c.execute(
                        "INSERT INTO messages(account_id,folder_id,uid,thread_id,message_id_hdr,in_reply_to,refs_json,from_json,to_json,cc_json,bcc_json,reply_to_json,subject,snippet,date,unread,starred,has_att,size,subject_norm,remote_id)
                         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        params![
                            m.account_id,
                            m.folder_id,
                            next_uid(m.folder_id)?,
                            m.thread_id,
                            m.message_id_hdr,
                            m.in_reply_to,
                            to_json(&m.refs),
                            to_json(&m.from),
                            to_json(&m.to),
                            to_json(&m.cc),
                            to_json(&m.bcc),
                            to_json(&m.reply_to),
                            m.subject,
                            m.snippet,
                            m.date,
                            m.unread,
                            m.starred,
                            m.has_att,
                            m.size,
                            norm,
                            m.remote_id
                        ],
                    )?;
                    let id = c.last_insert_rowid();
                    let rcpt: Vec<Address> = m.to.iter().chain(&m.cc).cloned().collect();
                    c.execute(
                        "INSERT INTO fts(rowid,subject,sender,recipients,body) VALUES(?,?,?,?,?)",
                        params![id, m.subject, fmt_addrs(&m.from), fmt_addrs(&rcpt), ""],
                    )?;
                    Ok(UpsertOutcome { id, is_new: true, changed: true })
                }
                Some((id, folder, unread, starred, has_att, body_fetched)) => {
                    let mut changed = false;
                    if folder != m.folder_id {
                        c.execute("UPDATE messages SET folder_id=?, uid=? WHERE id=?", params![m.folder_id, next_uid(m.folder_id)?, id])?;
                        changed = true;
                    }
                    if apply_flags && (unread != m.unread || starred != m.starred) {
                        c.execute("UPDATE messages SET unread=?, starred=? WHERE id=?", params![m.unread, m.starred, id])?;
                        changed = true;
                    }
                    if has_att != m.has_att {
                        c.execute("UPDATE messages SET has_att=? WHERE id=?", params![m.has_att, id])?;
                        changed = true;
                    }
                    c.execute(
                        "UPDATE messages SET thread_id=?, message_id_hdr=?, in_reply_to=?, refs_json=?, size=? WHERE id=?",
                        params![m.thread_id, m.message_id_hdr, m.in_reply_to, to_json(&m.refs), m.size, id],
                    )?;
                    if !body_fetched && !m.snippet.is_empty() {
                        c.execute("UPDATE messages SET snippet=? WHERE id=?", params![m.snippet, id])?;
                    }
                    Ok(UpsertOutcome { id, is_new: false, changed })
                }
            }
        })
    }

    pub fn message_by_remote(&self, account_id: &str, remote_id: &str) -> AppResult<Option<i64>> {
        self.read(|c| {
            Ok(c.query_row("SELECT id FROM messages WHERE account_id=? AND remote_id=?", params![account_id, remote_id], |r| r.get(0))
                .optional()?)
        })
    }

    /// Delete local copies of emails destroyed on the server. Returns the folders that lost messages.
    pub fn delete_by_remote(&self, account_id: &str, remote_ids: &[String]) -> AppResult<Vec<i64>> {
        self.with(|c| {
            let mut folders = Vec::new();
            for rid in remote_ids {
                let row: Option<(i64, i64)> = c
                    .query_row("SELECT id, folder_id FROM messages WHERE account_id=? AND remote_id=?", params![account_id, rid], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?;
                if let Some((id, folder)) = row {
                    c.execute("DELETE FROM fts WHERE rowid=?", [id])?;
                    c.execute("DELETE FROM messages WHERE id=?", [id])?;
                    if !folders.contains(&folder) {
                        folders.push(folder);
                    }
                }
            }
            Ok(folders)
        })
    }

    /// Forget every synced message of an account (JMAP state was lost); folders and pending ops stay.
    pub fn clear_account_messages(&self, account_id: &str) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM fts WHERE rowid IN (SELECT id FROM messages WHERE account_id=?)", [account_id])?;
            c.execute("DELETE FROM messages WHERE account_id=?", [account_id])?;
            Ok(())
        })
    }

    pub fn remote_ids_with_pending_ops(&self, account_id: &str) -> AppResult<std::collections::HashSet<String>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT DISTINCT remote_id FROM outbox WHERE account_id=? AND remote_id IS NOT NULL")?;
            let rows = st.query_map([account_id], |r| r.get::<_, String>(0))?.collect::<Result<_, _>>()?;
            Ok(rows)
        })
    }

    /// Newest messages of a folder whose body has not been fetched: (local id, JMAP id).
    pub fn remote_without_body(&self, folder_id: i64, limit: u32) -> AppResult<Vec<(i64, String)>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT id, remote_id FROM messages WHERE folder_id=? AND body_fetched=0 AND remote_id IS NOT NULL ORDER BY date DESC, id DESC LIMIT ?",
            )?;
            let rows = st.query_map(params![folder_id, limit], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Account that owns a conversation (for server-side thread completion).
    pub fn account_of_thread(&self, thread_id: &str) -> AppResult<Option<String>> {
        self.read(|c| Ok(c.query_row("SELECT account_id FROM messages WHERE thread_id=? LIMIT 1", [thread_id], |r| r.get(0)).optional()?))
    }

    // ---------------- search ----------------

    /// Turn free text into a safe FTS5 query: every word becomes a quoted prefix term (AND).
    pub fn fts_query(q: &str) -> Option<String> {
        let terms: Vec<String> = q
            .split_whitespace()
            .map(|w| {
                w.chars()
                    .filter(|c| c.is_alphanumeric() || matches!(c, '@' | '.' | '_' | '-'))
                    .collect::<String>()
            })
            .map(|w| w.trim_matches(['.', '-']).to_string())
            .filter(|w| !w.is_empty())
            .map(|w| format!("\"{w}\"*"))
            .collect();
        if terms.is_empty() {
            None
        } else {
            Some(terms.join(" "))
        }
    }

    pub fn search(
        &self,
        query: &str,
        account_id: Option<&str>,
        cursor: Option<&str>,
        limit: u32,
    ) -> AppResult<Page<MessageSummary>> {
        let Some(q) = Self::fts_query(query) else {
            return Ok(Page { items: vec![], next_cursor: None });
        };
        let limit = limit.clamp(1, 200) as i64;
        let offset: i64 = match cursor {
            Some(c) => c.parse().map_err(|_| AppError::invalid("bad cursor"))?,
            None => 0,
        };
        self.read(|c| {
            let sql = format!(
                "SELECT {} FROM fts JOIN messages m ON m.id = fts.rowid JOIN folders f ON f.id=m.folder_id
                 WHERE fts MATCH ?1 AND (?2 IS NULL OR m.account_id=?2) AND COALESCE(f.role,'') NOT IN ('trash','junk')
                 ORDER BY m.date DESC, m.id DESC LIMIT ?3 OFFSET ?4",
                Self::SUMMARY_COLS
            );
            let mut st = c.prepare(&sql)?;
            let rows = st
                .query_map(params![q, account_id, limit + 1, offset], Self::summary_from_row)
                .map_err(|e| AppError::invalid(format!("search query: {e}")))?
                .collect::<Result<Vec<_>, _>>()?;
            let mut items: Vec<MessageSummary> = rows.into_iter().map(|(s, _)| s).collect();
            let mut next_cursor = None;
            if items.len() as i64 > limit {
                items.truncate(limit as usize);
                next_cursor = Some((offset + limit).to_string());
            }
            Ok(Page { items, next_cursor })
        })
    }

    // ---------------- outbox ----------------

    pub fn push_op(&self, account_id: &str, folder_id: i64, uid: u32, kind: &OutboxKind) -> AppResult<()> {
        self.push_op_remote(account_id, folder_id, uid, None, kind)
    }

    /// Queue an operation; unlisted accounts address the message by its JMAP id (`remote_id`).
    pub fn push_op_remote(&self, account_id: &str, folder_id: i64, uid: u32, remote_id: Option<&str>, kind: &OutboxKind) -> AppResult<()> {
        let (op, arg): (&str, Option<String>) = match kind {
            OutboxKind::SetSeen(v) => ("seen", Some(v.to_string())),
            OutboxKind::SetFlagged(v) => ("flagged", Some(v.to_string())),
            OutboxKind::Move(p) => ("move", Some(p.clone())),
            OutboxKind::Delete(p) => ("delete", p.clone()),
        };
        self.with(|c| {
            c.execute(
                "INSERT INTO outbox(account_id,folder_id,uid,op,arg,remote_id) VALUES(?,?,?,?,?,?)",
                params![account_id, folder_id, uid, op, arg, remote_id],
            )?;
            Ok(())
        })
    }

    pub fn pending_ops(&self, account_id: &str) -> AppResult<Vec<OutboxOp>> {
        self.read(|c| {
            let mut st =
                c.prepare("SELECT id,account_id,folder_id,uid,op,arg,remote_id FROM outbox WHERE account_id=? ORDER BY id")?;
            let rows = st
                .query_map([account_id], |r| {
                    let op: String = r.get(4)?;
                    let arg: Option<String> = r.get(5)?;
                    let kind = match op.as_str() {
                        "seen" => OutboxKind::SetSeen(arg.as_deref() == Some("true")),
                        "flagged" => OutboxKind::SetFlagged(arg.as_deref() == Some("true")),
                        "move" => OutboxKind::Move(arg.unwrap_or_default()),
                        _ => OutboxKind::Delete(arg),
                    };
                    Ok(OutboxOp { id: r.get(0)?, account_id: r.get(1)?, folder_id: r.get(2)?, uid: r.get(3)?, kind, remote_id: r.get(6)? })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn complete_op(&self, id: i64) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM outbox WHERE id=?", [id])?;
            Ok(())
        })
    }

    pub fn uids_with_pending_ops(&self, folder_id: i64) -> AppResult<Vec<u32>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT DISTINCT uid FROM outbox WHERE folder_id=?")?;
            let rows = st.query_map([folder_id], |r| r.get(0))?.collect::<Result<Vec<u32>, _>>()?;
            Ok(rows)
        })
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub fn cfg_for_tests() -> ServerConfig {
        cfg()
    }

    fn cfg() -> ServerConfig {
        ServerConfig {
            imap_host: "h".into(),
            imap_port: 993,
            imap_security: Security::Tls,
            smtp_host: "h".into(),
            smtp_port: 465,
            smtp_security: Security::Tls,
            username: "u".into(),
        }
    }

    pub fn seed(s: &Store) -> (i64, i64) {
        s.insert_account(&AccountRow {
            id: "a1".into(),
            email: "me@example.org".into(),
            display_name: "Me".into(),
            provider: Provider::Custom,
            color: "#fff".into(),
            status: AccountStatus::Ok,
            last_sync_at: None,
            config: cfg(),
            kind: AccountType::Imap,
            auth: AuthKind::Password,
        })
        .unwrap();
        let inbox = s.upsert_folder("a1", "INBOX", "Inbox", Some(Role::Inbox)).unwrap();
        let trash = s.upsert_folder("a1", "Trash", "Trash", Some(Role::Trash)).unwrap();
        (inbox, trash)
    }

    fn msg(folder: i64, uid: u32, date: i64, subject: &str, unread: bool) -> NewMessage {
        NewMessage {
            account_id: "a1".into(),
            folder_id: folder,
            uid,
            thread_id: format!("t{uid}"),
            message_id_hdr: Some(format!("m{uid}@x")),
            in_reply_to: None,
            refs: vec![],
            from: vec![Address { name: Some("Ann".into()), email: "ann@example.com".into() }],
            to: vec![],
            cc: vec![],
            bcc: vec![],
            reply_to: vec![],
            subject: subject.into(),
            date,
            unread,
            starred: false,
            has_att: false,
            size: 10,
        }
    }

    #[test]
    fn insert_list_paginate_newest_first() {
        let s = Store::open_in_memory([1; 32]).unwrap();
        let (inbox, _) = seed(&s);
        for i in 1..=5u32 {
            s.insert_message(&msg(inbox, i, 1000 + i as i64, &format!("s{i}"), i % 2 == 0)).unwrap();
        }
        let mb = MailboxRef::Folder { folder_id: inbox.to_string() };
        let p1 = s.list_messages(&mb, None, 2).unwrap();
        assert_eq!(p1.items.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["s5", "s4"]);
        let p2 = s.list_messages(&mb, p1.next_cursor.as_deref(), 2).unwrap();
        assert_eq!(p2.items.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["s3", "s2"]);
        let p3 = s.list_messages(&mb, p2.next_cursor.as_deref(), 2).unwrap();
        assert_eq!(p3.items.len(), 1);
        assert!(p3.next_cursor.is_none());
    }

    #[test]
    fn unified_roles_and_counts() {
        let s = Store::open_in_memory([1; 32]).unwrap();
        let (inbox, trash) = seed(&s);
        s.insert_message(&msg(inbox, 1, 10, "in", true)).unwrap();
        let t = s.insert_message(&msg(trash, 1, 20, "tr", true)).unwrap();
        s.set_flags_local(&[t], None, Some(true)).unwrap();
        let u = |role| s.list_messages(&MailboxRef::Unified { role }, None, 10).unwrap().items.len();
        assert_eq!(u(UnifiedRole::Inbox), 1);
        assert_eq!(u(UnifiedRole::Trash), 1);
        assert_eq!(u(UnifiedRole::Unread), 1, "trash excluded from unread");
        assert_eq!(u(UnifiedRole::Starred), 0, "trash excluded from starred");
        let f = s.list_folders(Some("a1")).unwrap();
        assert_eq!(f[0].unread, 1);
        assert_eq!(f[0].total, 1);
    }

    #[test]
    fn flags_and_server_flag_application() {
        let s = Store::open_in_memory([1; 32]).unwrap();
        let (inbox, _) = seed(&s);
        let id = s.insert_message(&msg(inbox, 7, 10, "x", true)).unwrap();
        s.set_flags_local(&[id], Some(false), Some(true)).unwrap();
        let row = s.get_message_row(id).unwrap();
        assert!(!row.summary.unread && row.summary.starred);
        assert!(!s.apply_server_flags(inbox, 7, false, true).unwrap(), "no change reported");
        assert!(s.apply_server_flags(inbox, 7, true, true).unwrap());
    }

    #[test]
    fn fts_search_finds_subject_sender_and_body() {
        let s = Store::open_in_memory([1; 32]).unwrap();
        let (inbox, trash) = seed(&s);
        let a = s.insert_message(&msg(inbox, 1, 10, "Quarterly invoice", true)).unwrap();
        s.insert_message(&msg(inbox, 2, 11, "lunch", true)).unwrap();
        s.insert_message(&msg(trash, 3, 12, "invoice in trash", true)).unwrap();
        s.store_body(a, Some("please pay the zebra account"), None, "please pay", &[]).unwrap();
        let q = |t: &str| s.search(t, None, None, 10).unwrap().items.len();
        assert_eq!(q("invoice"), 1, "trash excluded");
        assert_eq!(q("zebra"), 1);
        assert_eq!(q("ann@example.com"), 2);
        assert_eq!(q("inv"), 1, "prefix");
        assert_eq!(q("\"; DROP TABLE messages; --"), 0);
        assert_eq!(q("   "), 0);
    }

    #[test]
    fn fts_query_is_sanitized() {
        assert_eq!(Store::fts_query("a b").as_deref(), Some("\"a\"* \"b\"*"));
        assert_eq!(Store::fts_query("NEAR( OR \"").as_deref(), Some("\"NEAR\"* \"OR\"*"));
        assert_eq!(Store::fts_query("()*"), None);
    }

    #[test]
    fn body_and_attachments_round_trip() {
        let s = Store::open_in_memory([1; 32]).unwrap();
        let (inbox, _) = seed(&s);
        let id = s.insert_message(&msg(inbox, 1, 10, "x", true)).unwrap();
        let att = AttachmentRow {
            id: 0,
            idx: 0,
            filename: "a.txt".into(),
            mime: "text/plain".into(),
            size: 3,
            inline: false,
            content_id: None,
            data: Some(vec![1, 2, 3]),
            blob_id: None,
        };
        s.store_body(id, Some("t"), Some("<p>h</p>"), "t", &[att]).unwrap();
        let row = s.get_message_row(id).unwrap();
        assert!(row.body_fetched && row.summary.has_attachments);
        assert_eq!(row.body_html.as_deref(), Some("<p>h</p>"));
        let a = s.attachments_of(id, true).unwrap();
        assert_eq!(a[0].data.as_deref(), Some(&[1u8, 2, 3][..]));
        assert!(s.attachments_of(id, false).unwrap()[0].data.is_none());
    }

    #[test]
    fn uid_housekeeping_and_outbox() {
        let s = Store::open_in_memory([1; 32]).unwrap();
        let (inbox, _) = seed(&s);
        for u in 1..=3 {
            s.insert_message(&msg(inbox, u, u as i64, "x", true)).unwrap();
        }
        s.delete_by_uids(inbox, &[2]).unwrap();
        let mut uids = s.local_uids(inbox).unwrap();
        uids.sort();
        assert_eq!(uids, vec![1, 3]);
        s.push_op("a1", inbox, 1, &OutboxKind::SetSeen(true)).unwrap();
        s.push_op("a1", inbox, 3, &OutboxKind::Move("Archive".into())).unwrap();
        let ops = s.pending_ops("a1").unwrap();
        assert_eq!(ops.len(), 2);
        assert_eq!(ops[1].kind, OutboxKind::Move("Archive".into()));
        assert_eq!(s.uids_with_pending_ops(inbox).unwrap().len(), 2);
        s.complete_op(ops[0].id).unwrap();
        assert_eq!(s.pending_ops("a1").unwrap().len(), 1);
        s.clear_folder(inbox).unwrap();
        assert!(s.local_uids(inbox).unwrap().is_empty());
        assert!(s.pending_ops("a1").unwrap().is_empty());
    }

    #[test]
    fn account_delete_cascades() {
        let s = Store::open_in_memory([1; 32]).unwrap();
        let (inbox, _) = seed(&s);
        s.insert_message(&msg(inbox, 1, 1, "needle", true)).unwrap();
        s.delete_account("a1").unwrap();
        assert!(s.list_account_rows().unwrap().is_empty());
        assert!(s.list_folders(None).unwrap().is_empty());
        assert_eq!(s.search("needle", None, None, 5).unwrap().items.len(), 0);
    }

    #[test]
    fn encrypted_snapshot_round_trip_and_wrong_key() {
        let dir = std::env::temp_dir().join(format!("um-test-{}", uuid::Uuid::new_v4()));
        let path = dir.join("store.db");
        {
            let s = Store::open(&path, [9; 32]).unwrap();
            let (inbox, _) = seed(&s);
            s.insert_message(&msg(inbox, 1, 1, "secret subject", true)).unwrap();
            s.flush().unwrap();
        }
        let raw = std::fs::read(&path).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("secret subject"), "snapshot must be encrypted");
        assert!(!raw.windows(15).any(|w| w == b"SQLite format 3"));
        let s = Store::open(&path, [9; 32]).unwrap();
        assert_eq!(s.search("secret", None, None, 5).unwrap().items.len(), 1);
        assert!(Store::open(&path, [8; 32]).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod migration_tests {
    use super::*;

    /// A version-1 snapshot (IMAP only, before unlisted accounts existed) opens, is migrated, and then holds JMAP data.
    #[test]
    fn version_one_snapshot_is_migrated() {
        let v1 = SCHEMA
            .replace(",\n  auth TEXT NOT NULL DEFAULT 'password'", "")
            .replace(",\n  kind TEXT NOT NULL DEFAULT 'imap', sync_json TEXT", "")
            .replace(", remote_id TEXT,\n  UNIQUE(account_id, path)", ",\n  UNIQUE(account_id, path)")
            .replace(", remote_id TEXT,\n  UNIQUE(folder_id, uid)", ",\n  UNIQUE(folder_id, uid)")
            .replace("data BLOB, blob_id TEXT,", "data BLOB,")
            .replace("arg TEXT, remote_id TEXT", "arg TEXT")
            .replace("CREATE UNIQUE INDEX messages_remote ON messages(account_id, remote_id) WHERE remote_id IS NOT NULL;\n", "")
            .replace("CREATE UNIQUE INDEX folders_remote ON folders(account_id, remote_id) WHERE remote_id IS NOT NULL;\n", "");
        assert!(!v1.contains("remote_id") && !v1.contains("sync_json"));
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&v1).unwrap();
        conn.pragma_update(None, "user_version", 1).unwrap();
        conn.execute(
            "INSERT INTO accounts(id,email,display_name,provider,color,status,config_json,created_at) VALUES('old','o@example.org','O','custom','#fff','ok',?,1)",
            [serde_json::to_string(&super::tests::cfg_for_tests()).unwrap()],
        )
        .unwrap();
        let plain = conn.serialize(MAIN_DB).unwrap().to_vec();
        let dir = std::env::temp_dir().join(format!("um-mig-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("store.db");
        std::fs::write(&path, encrypt(&[6; 32], &plain).unwrap()).unwrap();

        let s = Store::open(&path, [6; 32]).unwrap();
        let rows = s.list_account_rows().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, AccountType::Imap, "existing accounts stay IMAP");
        let f = s.upsert_folder_remote("old", "mb1", "Inbox", "Inbox", Some(Role::Inbox)).unwrap();
        let m = JmapMessage {
            account_id: "old".into(), folder_id: f, remote_id: "e1".into(), thread_id: "t".into(), message_id_hdr: None, in_reply_to: None,
            refs: vec![], from: vec![], to: vec![], cc: vec![], bcc: vec![], reply_to: vec![], subject: "s".into(), snippet: "".into(),
            date: 1, unread: true, starred: false, has_att: false, size: 1,
        };
        assert!(s.upsert_jmap_message(&m, true).unwrap().is_new);
        assert!(!s.upsert_jmap_message(&m, true).unwrap().is_new, "same email id updates in place");
        s.flush().unwrap();
        let version: i32 = {
            let again = Store::open(&path, [6; 32]).unwrap();
            again.read(|c| Ok(c.pragma_query_value(None, "user_version", |r| r.get(0))?)).unwrap()
        };
        assert_eq!(version, SCHEMA_VERSION);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn jmap_message_moves_between_folders_and_respects_pending_flags() {
        let s = Store::open_in_memory([1; 32]).unwrap();
        s.insert_account(&AccountRow {
            id: "a".into(), email: "a@unlistd.xyz".into(), display_name: "A".into(), provider: Provider::Unlisted, color: "#fff".into(),
            status: AccountStatus::Ok, last_sync_at: None, config: super::tests::cfg_for_tests(), kind: AccountType::Unlisted, auth: AuthKind::Session,
        })
        .unwrap();
        let inbox = s.upsert_folder_remote("a", "mb-in", "Inbox", "Inbox", Some(Role::Inbox)).unwrap();
        let trash = s.upsert_folder_remote("a", "mb-tr", "Trash", "Trash", Some(Role::Trash)).unwrap();
        let mut m = JmapMessage {
            account_id: "a".into(), folder_id: inbox, remote_id: "e1".into(), thread_id: "t".into(), message_id_hdr: None, in_reply_to: None,
            refs: vec![], from: vec![], to: vec![], cc: vec![], bcc: vec![], reply_to: vec![], subject: "s".into(), snippet: "p".into(),
            date: 1, unread: true, starred: false, has_att: false, size: 1,
        };
        let id = s.upsert_jmap_message(&m, true).unwrap().id;
        m.folder_id = trash;
        m.unread = false;
        let o = s.upsert_jmap_message(&m, false).unwrap();
        assert!(o.changed && !o.is_new && o.id == id);
        let row = s.get_message_row(id).unwrap();
        assert_eq!(row.folder_id, trash);
        assert!(row.summary.unread, "flags are kept while a local change is pending");
        assert_eq!(row.remote_id.as_deref(), Some("e1"));
        s.push_op_remote("a", trash, row.uid, Some("e1"), &OutboxKind::SetSeen(true)).unwrap();
        assert!(s.remote_ids_with_pending_ops("a").unwrap().contains("e1"));
        assert_eq!(s.pending_ops("a").unwrap()[0].remote_id.as_deref(), Some("e1"));
        assert_eq!(s.delete_by_remote("a", &["e1".into()]).unwrap(), vec![trash]);
        assert!(s.message_by_remote("a", "e1").unwrap().is_none());
        // folder removal on the server
        s.retain_folders_remote("a", &["mb-in".into()]).unwrap();
        assert_eq!(s.folder_remote_map("a").unwrap().len(), 1);
    }
}
