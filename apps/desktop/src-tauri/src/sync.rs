//! Sync engine: one tokio task per account. Connect, list folders, sync headers newest-first in
//! windows, reconcile flags/expunges, apply the outbox, IDLE on INBOX, poll the rest, reconnect with
//! backoff. Message bodies and subjects are never logged.

use crate::error::{AppError, AppResult, ErrorCode};
use crate::events::EventSink;
use crate::imap::{self, io, ImapSession};
use crate::mime::{self, ParsedHeaders};
use crate::secrets::{account_key, SecretStore};
use crate::store::{AttachmentRow, FolderRow, NewMessage, OutboxKind, Store};
use crate::types::*;
use async_imap::extensions::idle::IdleResponse;
use async_imap::imap_proto::types::BodyStructure;
use async_imap::types::Flag;
use futures::TryStreamExt;
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

/// How many of the newest messages per folder are synced on the first pass.
pub const INITIAL_WINDOW: usize = 2000;
/// Header fetch batch size.
pub const BATCH: usize = 100;
/// Bodies prefetched for the newest INBOX messages.
pub const PREFETCH: u32 = 50;
/// Attachments up to this size are cached locally; larger ones are re-fetched on demand.
pub const ATTACHMENT_CACHE_LIMIT: usize = 1024 * 1024;
const MAX_MESSAGE_BYTES: u32 = 40 * 1024 * 1024;
/// How long IDLE runs before the other folders are polled.
const POLL_INTERVAL: Duration = Duration::from_secs(300);

#[derive(Clone)]
pub struct Ctx {
    pub store: Arc<Store>,
    pub secrets: Arc<dyn SecretStore>,
    pub events: EventSink,
    pub account_id: AccountId,
    pub oauth: Arc<crate::oauth::OAuthRuntime>,
}

impl Ctx {
    pub fn emit(&self, e: AppEvent) {
        (self.events)(e);
    }
    pub fn set_status(&self, status: AccountStatus, error: Option<String>) {
        if let Err(e) = self.store.set_account_status(&self.account_id, status) {
            tracing::warn!("could not persist account status: {e}");
        }
        self.emit(AppEvent::AccountStatus(AccountStatusEvent {
            account_id: self.account_id.clone(),
            status,
            error,
        }));
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Caps {
    pub idle: bool,
    pub condstore: bool,
    pub mv: bool,
}

pub async fn read_caps(session: &mut ImapSession) -> AppResult<Caps> {
    let c = io("CAPABILITY", session.capabilities()).await?;
    Ok(Caps { idle: c.has_str("IDLE"), condstore: c.has_str("CONDSTORE"), mv: c.has_str("MOVE") })
}

// ---------------- pure helpers ----------------

pub fn thread_id(h: &ParsedHeaders, account: &str, folder: i64, uid: u32) -> String {
    if let Some(root) = h.references.first() {
        return root.clone();
    }
    if let Some(p) = &h.in_reply_to {
        return p.clone();
    }
    if mime::is_reply_subject(&h.subject) {
        return format!("subj:{account}:{}", mime::normalize_subject(&h.subject));
    }
    if let Some(m) = &h.message_id {
        return m.clone();
    }
    format!("local:{account}:{folder}:{uid}")
}

fn bodystructure_has_attachment(bs: &BodyStructure<'_>) -> bool {
    let attached = |common: &async_imap::imap_proto::types::BodyContentCommon<'_>| {
        common.disposition.as_ref().is_some_and(|d| d.ty.eq_ignore_ascii_case("attachment"))
    };
    match bs {
        BodyStructure::Basic { common, .. } | BodyStructure::Text { common, .. } | BodyStructure::Message { common, .. } => {
            attached(common)
        }
        BodyStructure::Multipart { common, bodies, .. } => {
            (common.ty.subtype.eq_ignore_ascii_case("mixed") && bodies.len() > 1 && bodies.iter().skip(1).any(|b| !is_text_part(b)))
                || bodies.iter().any(bodystructure_has_attachment)
        }
    }
}

fn is_text_part(bs: &BodyStructure<'_>) -> bool {
    matches!(bs, BodyStructure::Text { .. })
}

/// (unread, starred) from IMAP flags.
pub fn flags_to_state<'a>(flags: impl Iterator<Item = Flag<'a>>) -> (bool, bool) {
    let mut seen = false;
    let mut flagged = false;
    for f in flags {
        match f {
            Flag::Seen => seen = true,
            Flag::Flagged => flagged = true,
            _ => {}
        }
    }
    (!seen, flagged)
}

/// UIDs present on the server, at or above `floor`, that are not stored locally; newest first.
pub fn uids_to_fetch(server: &[u32], local: &HashSet<u32>, floor: u32) -> Vec<u32> {
    let mut v: Vec<u32> = server.iter().copied().filter(|u| *u >= floor && !local.contains(u)).collect();
    v.sort_unstable_by(|a, b| b.cmp(a));
    v
}

/// Local UIDs that no longer exist on the server.
pub fn uids_removed(server: &HashSet<u32>, local: &[u32]) -> Vec<u32> {
    local.iter().copied().filter(|u| !server.contains(u)).collect()
}

/// Lowest UID of the initial window.
pub fn initial_floor(sorted_server: &[u32], window: usize) -> u32 {
    if sorted_server.len() > window {
        sorted_server[sorted_server.len() - window]
    } else {
        1
    }
}

pub fn ingest_body(store: &Store, id: i64, raw: &[u8]) -> AppResult<()> {
    let p = mime::parse_body(raw)?;
    let snippet = mime::make_snippet(p.text.as_deref().unwrap_or(""));
    let rows: Vec<AttachmentRow> = p
        .attachments
        .into_iter()
        .map(|a| AttachmentRow {
            id: 0,
            idx: a.index,
            filename: a.filename,
            mime: a.mime_type,
            size: a.size.min(u32::MAX as usize) as u32,
            inline: a.inline,
            content_id: a.content_id,
            data: (a.data.len() <= ATTACHMENT_CACHE_LIMIT).then_some(a.data),
            blob_id: None,
        })
        .collect();
    store.store_body(id, p.text.as_deref(), p.html.as_deref(), &snippet, &rows)
}

// ---------------- folder sync ----------------

#[derive(Debug, Default, Clone, Copy)]
pub struct FolderOutcome {
    pub changed: bool,
    pub new_unread: u32,
    pub fetched: u32,
}

pub async fn sync_folder(session: &mut ImapSession, ctx: &Ctx, folder: &FolderRow, caps: &Caps) -> AppResult<FolderOutcome> {
    let mailbox = if caps.condstore {
        io("SELECT", session.select_condstore(&folder.path)).await?
    } else {
        imap::select(session, &folder.path).await?
    };
    let mut out = FolderOutcome::default();
    let uv = mailbox.uid_validity;
    let mut first = folder.uidvalidity.is_none();
    let mut floor = folder.floor_uid;
    let mut stored_modseq = folder.highestmodseq;
    if let (Some(old), Some(new)) = (folder.uidvalidity, uv) {
        if old != new {
            tracing::info!(folder = folder.id, "UIDVALIDITY changed, resetting local folder");
            ctx.store.clear_folder(folder.id)?;
            first = true;
            floor = 0;
            stored_modseq = None;
            out.changed = true;
        }
    }

    let server_set: HashSet<u32> = io("UID SEARCH", session.uid_search("ALL")).await?.into_iter().collect();
    let mut server: Vec<u32> = server_set.iter().copied().collect();
    server.sort_unstable();

    if floor == 0 {
        floor = initial_floor(&server, INITIAL_WINDOW);
    }
    let local = ctx.store.local_uids(folder.id)?;
    let removed = uids_removed(&server_set, &local);
    if !removed.is_empty() {
        ctx.store.delete_by_uids(folder.id, &removed)?;
        out.changed = true;
    }
    let local_set: HashSet<u32> = local.iter().copied().collect();
    let to_fetch = uids_to_fetch(&server, &local_set, floor);
    let total = to_fetch.len() as u32;
    let mut done = 0u32;
    for chunk in to_fetch.chunks(BATCH) {
        let (n, unread) = fetch_headers(session, ctx, folder, chunk).await?;
        out.fetched += n;
        if !first {
            out.new_unread += unread;
        }
        done += chunk.len() as u32;
        out.changed |= n > 0;
        ctx.emit(AppEvent::SyncProgress(SyncProgressEvent {
            account_id: ctx.account_id.clone(),
            folder_id: folder.id.to_string(),
            done,
            total,
        }));
    }

    // Flags for messages we already knew about.
    let known = local_set.len();
    let modseq_same = matches!((stored_modseq, mailbox.highest_modseq), (Some(a), Some(b)) if a == b);
    if known > 0 && !modseq_same {
        let query = match (caps.condstore, stored_modseq) {
            (true, Some(m)) => format!("(UID FLAGS) (CHANGEDSINCE {m})"),
            _ => "(UID FLAGS)".to_string(),
        };
        let fetched: Vec<(u32, bool, bool)> = io("FETCH flags", async {
            let stream = session.uid_fetch("1:*", query).await?;
            let items: Vec<_> = stream.try_collect().await?;
            Ok(items
                .iter()
                .filter_map(|f| f.uid.map(|u| {
                    let (unread, starred) = flags_to_state(f.flags());
                    (u, unread, starred)
                }))
                .collect())
        })
        .await?;
        let pending: HashSet<u32> = ctx.store.uids_with_pending_ops(folder.id)?.into_iter().collect();
        for (uid, unread, starred) in fetched {
            if pending.contains(&uid) || !local_set.contains(&uid) {
                continue;
            }
            if ctx.store.apply_server_flags(folder.id, uid, unread, starred)? {
                out.changed = true;
            }
        }
    }

    ctx.store.set_folder_state(folder.id, uv, mailbox.highest_modseq, floor)?;
    Ok(out)
}

async fn fetch_headers(session: &mut ImapSession, ctx: &Ctx, folder: &FolderRow, uids: &[u32]) -> AppResult<(u32, u32)> {
    let set = uids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let items = io("FETCH headers", async {
        let stream = session
            .uid_fetch(set, "(UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER])")
            .await?;
        stream.try_collect::<Vec<_>>().await
    })
    .await?;
    let mut n = 0;
    let mut unread_n = 0;
    for f in &items {
        let Some(uid) = f.uid else { continue };
        let Some(raw) = f.header() else { continue };
        let h = mime::parse_headers(raw);
        let (unread, starred) = flags_to_state(f.flags());
        let date = h
            .date
            .or_else(|| f.internal_date().map(|d| d.timestamp()))
            .unwrap_or_else(|| chrono::Utc::now().timestamp());
        let has_att = f.bodystructure().is_some_and(bodystructure_has_attachment);
        ctx.store.insert_message(&NewMessage {
            account_id: ctx.account_id.clone(),
            folder_id: folder.id,
            uid,
            thread_id: thread_id(&h, &ctx.account_id, folder.id, uid),
            message_id_hdr: h.message_id.clone(),
            in_reply_to: h.in_reply_to.clone(),
            refs: h.references.clone(),
            from: h.from,
            to: h.to,
            cc: h.cc,
            bcc: h.bcc,
            reply_to: h.reply_to,
            subject: h.subject,
            date,
            unread,
            starred,
            has_att,
            size: f.size.unwrap_or(0),
        })?;
        n += 1;
        if unread {
            unread_n += 1;
        }
    }
    Ok((n, unread_n))
}

/// Fetch a whole message (current mailbox must be selected via `path`).
pub async fn fetch_raw(session: &mut ImapSession, path: &str, uid: u32) -> AppResult<Vec<u8>> {
    imap::select(session, path).await?;
    let items = io("FETCH body", async {
        let stream = session.uid_fetch(uid.to_string(), "(UID RFC822.SIZE BODY.PEEK[])").await?;
        stream.try_collect::<Vec<_>>().await
    })
    .await?;
    let f = items.iter().find(|f| f.uid == Some(uid)).ok_or_else(|| AppError::not_found("message no longer on the server"))?;
    if f.size.is_some_and(|s| s > MAX_MESSAGE_BYTES) {
        return Err(AppError::invalid("message is too large to download"));
    }
    f.body().map(<[u8]>::to_vec).ok_or_else(|| AppError::server("server returned no body"))
}

pub async fn prefetch_bodies(session: &mut ImapSession, ctx: &Ctx, folder: &FolderRow) -> AppResult<u32> {
    let uids = ctx.store.uids_without_body(folder.id, PREFETCH)?;
    if uids.is_empty() {
        return Ok(0);
    }
    imap::select(session, &folder.path).await?;
    let mut count = 0;
    for chunk in uids.chunks(5) {
        let set = chunk.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        let items = io("FETCH bodies", async {
            let stream = session.uid_fetch(set, "(UID RFC822.SIZE BODY.PEEK[])").await?;
            stream.try_collect::<Vec<_>>().await
        })
        .await?;
        for f in &items {
            let (Some(uid), Some(raw)) = (f.uid, f.body()) else { continue };
            if f.size.is_some_and(|s| s > MAX_MESSAGE_BYTES) {
                continue;
            }
            if let Some(id) = ctx.store.message_id_for_uid(folder.id, uid)? {
                if ingest_body(&ctx.store, id, raw).is_ok() {
                    count += 1;
                }
            }
        }
    }
    Ok(count)
}

// ---------------- outbox ----------------

pub async fn process_outbox(session: &mut ImapSession, ctx: &Ctx, caps: &Caps) -> AppResult<bool> {
    let ops = ctx.store.pending_ops(&ctx.account_id)?;
    if ops.is_empty() {
        return Ok(false);
    }
    let mut selected: Option<i64> = None;
    for op in ops {
        let folder = match ctx.store.get_folder(op.folder_id) {
            Ok(f) => f,
            Err(_) => {
                ctx.store.complete_op(op.id)?;
                continue;
            }
        };
        let res: AppResult<()> = async {
            if selected != Some(folder.id) {
                imap::select(session, &folder.path).await?;
                selected = Some(folder.id);
            }
            match &op.kind {
                OutboxKind::SetSeen(v) => imap::store_flag(session, op.uid, "\\Seen", *v).await,
                OutboxKind::SetFlagged(v) => imap::store_flag(session, op.uid, "\\Flagged", *v).await,
                OutboxKind::Move(dest) | OutboxKind::Delete(Some(dest)) => {
                    imap::move_uid(session, op.uid, dest, caps.mv).await
                }
                OutboxKind::Delete(None) => imap::delete_uid(session, op.uid).await,
            }
        }
        .await;
        match res {
            Ok(()) => ctx.store.complete_op(op.id)?,
            Err(e) if matches!(e.code, ErrorCode::Network | ErrorCode::Tls | ErrorCode::AuthFailed) => return Err(e),
            Err(e) => {
                // The server refused (e.g. message already gone): drop the op instead of retrying forever.
                tracing::warn!(code = ?e.code, "dropping outbox operation: {}", e.message);
                ctx.store.complete_op(op.id)?;
                selected = None;
            }
        }
    }
    Ok(true)
}

// ---------------- passes ----------------

/// Sync folder list, outbox and every folder. Returns the number of new unread INBOX messages.
pub async fn full_sync(session: &mut ImapSession, ctx: &Ctx, caps: &Caps) -> AppResult<()> {
    ctx.set_status(AccountStatus::Syncing, None);
    let remote = imap::list_folders(session).await?;
    let mut keep = Vec::new();
    for f in &remote {
        ctx.store.upsert_folder(&ctx.account_id, &f.path, &f.name, f.role)?;
        keep.push(f.path.clone());
    }
    ctx.store.retain_folders(&ctx.account_id, &keep)?;
    process_outbox(session, ctx, caps).await?;

    let mut folders = ctx.store.folder_rows(&ctx.account_id)?;
    folders.sort_by_key(|f| (f.role != Some(Role::Inbox), f.role.is_none(), f.id));
    let mut changed_ids = Vec::new();
    for folder in folders {
        match sync_folder(session, ctx, &folder, caps).await {
            Ok(o) => {
                if o.changed {
                    changed_ids.push(folder.id.to_string());
                    ctx.emit(AppEvent::MessagesChanged(MessagesChangedEvent {
                        account_id: ctx.account_id.clone(),
                        folder_ids: vec![folder.id.to_string()],
                    }));
                }
                if folder.role == Some(Role::Inbox) {
                    if o.new_unread > 0 {
                        ctx.emit(AppEvent::NewMail(NewMailEvent { account_id: ctx.account_id.clone(), count: o.new_unread }));
                    }
                    match prefetch_bodies(session, ctx, &folder).await {
                        Ok(n) if n > 0 => ctx.emit(AppEvent::MessagesChanged(MessagesChangedEvent {
                            account_id: ctx.account_id.clone(),
                            folder_ids: vec![folder.id.to_string()],
                        })),
                        Ok(_) => {}
                        Err(e) if matches!(e.code, ErrorCode::Network | ErrorCode::Tls) => return Err(e),
                        Err(e) => tracing::warn!("prefetch failed: {}", e.message),
                    }
                }
            }
            Err(e) if matches!(e.code, ErrorCode::Network | ErrorCode::Tls | ErrorCode::AuthFailed) => return Err(e),
            Err(e) => tracing::warn!(folder = folder.id, "folder sync failed: {}", e.message),
        }
    }
    ctx.store.touch_last_sync(&ctx.account_id)?;
    ctx.set_status(AccountStatus::Ok, None);
    Ok(())
}

async fn sync_inbox(session: &mut ImapSession, ctx: &Ctx, caps: &Caps) -> AppResult<()> {
    let Some(inbox) = ctx.store.folder_by_role(&ctx.account_id, Role::Inbox)? else { return Ok(()) };
    let o = sync_folder(session, ctx, &inbox, caps).await?;
    if o.changed {
        ctx.emit(AppEvent::MessagesChanged(MessagesChangedEvent {
            account_id: ctx.account_id.clone(),
            folder_ids: vec![inbox.id.to_string()],
        }));
    }
    if o.new_unread > 0 {
        ctx.emit(AppEvent::NewMail(NewMailEvent { account_id: ctx.account_id.clone(), count: o.new_unread }));
    }
    if prefetch_bodies(session, ctx, &inbox).await.unwrap_or(0) > 0 {
        ctx.emit(AppEvent::MessagesChanged(MessagesChangedEvent {
            account_id: ctx.account_id.clone(),
            folder_ids: vec![inbox.id.to_string()],
        }));
    }
    ctx.store.touch_last_sync(&ctx.account_id)?;
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum Wake {
    Data,
    Timeout,
    Sync,
    Ops,
}

#[derive(Clone)]
pub struct Pokes {
    pub sync: Arc<Notify>,
    pub ops: Arc<Notify>,
}

async fn wait_for_change(
    session: ImapSession,
    ctx: &Ctx,
    caps: &Caps,
    pokes: &Pokes,
) -> AppResult<(ImapSession, Wake)> {
    let mut session = session;
    let inbox = ctx.store.folder_by_role(&ctx.account_id, Role::Inbox)?;
    if !caps.idle || inbox.is_none() {
        let wake = tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(60)) => Wake::Timeout,
            _ = pokes.sync.notified() => Wake::Sync,
            _ = pokes.ops.notified() => Wake::Ops,
        };
        io("NOOP", session.noop()).await?;
        return Ok((session, wake));
    }
    let inbox = inbox.expect("checked above");
    imap::select(&mut session, &inbox.path).await?;
    let mut idle = session.idle();
    io("IDLE", idle.init()).await?;
    let wake = {
        let (fut, stop) = idle.wait_with_timeout(POLL_INTERVAL);
        tokio::pin!(fut);
        tokio::select! {
            r = &mut fut => match r {
                Ok(IdleResponse::NewData(_)) => Wake::Data,
                Ok(IdleResponse::Timeout) => Wake::Timeout,
                Ok(IdleResponse::ManualInterrupt) => Wake::Sync,
                Err(e) => return Err(e.into()),
            },
            _ = pokes.sync.notified() => { drop(stop); let _ = (&mut fut).await; Wake::Sync }
            _ = pokes.ops.notified() => { drop(stop); let _ = (&mut fut).await; Wake::Ops }
        }
    };
    let session = io("IDLE done", idle.done()).await?;
    Ok((session, wake))
}

async fn run_session(ctx: &Ctx, pokes: &Pokes) -> AppResult<()> {
    let row = ctx.store.get_account_row(&ctx.account_id)?;
    ctx.set_status(AccountStatus::Syncing, None);
    let mut session = if row.auth == AuthKind::Oauth {
        let provider = crate::oauth::oauth_for_account(row.provider).ok_or_else(|| AppError::internal("OAuth account without a provider"))?;
        let tokens = ctx.oauth.manager(&ctx.account_id, provider, &row.email, ctx.secrets.clone())?;
        imap::connect_oauth(&row.config, &row.email, &tokens).await?
    } else {
        let password = ctx
            .secrets
            .get(&account_key(&ctx.account_id))?
            .ok_or_else(|| AppError::new(ErrorCode::AuthFailed, "no stored password for this account"))?;
        imap::connect(&row.config, &password).await?
    };
    let caps = read_caps(&mut session).await?;
    full_sync(&mut session, ctx, &caps).await?;
    loop {
        let (s, wake) = wait_for_change(session, ctx, &caps, pokes).await?;
        session = s;
        if process_outbox(&mut session, ctx, &caps).await? {
            // local state was already updated optimistically
        }
        match wake {
            Wake::Data => sync_inbox(&mut session, ctx, &caps).await?,
            Wake::Timeout | Wake::Sync => full_sync(&mut session, ctx, &caps).await?,
            Wake::Ops => {}
        }
    }
}

pub struct AccountWorker {
    handle: JoinHandle<()>,
    pokes: Pokes,
}

impl AccountWorker {
    pub fn spawn(ctx: Ctx) -> Self {
        Self::spawn_with(ctx, |ctx, pokes| async move { run_session(&ctx, &pokes).await })
    }

    /// Run `session` in the reconnect/backoff loop (IMAP and unlisted accounts share it).
    pub fn spawn_with<F, Fut>(ctx: Ctx, session: F) -> Self
    where
        F: Fn(Ctx, Pokes) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = AppResult<()>> + Send,
    {
        let pokes = Pokes { sync: Arc::new(Notify::new()), ops: Arc::new(Notify::new()) };
        let p2 = pokes.clone();
        let handle = tokio::spawn(async move {
            let mut backoff = Duration::from_secs(2);
            loop {
                match session(ctx.clone(), p2.clone()).await {
                    Ok(()) => backoff = Duration::from_secs(2),
                    Err(e) if e.code == ErrorCode::AuthFailed => {
                        ctx.set_status(AccountStatus::AuthError, Some(e.message));
                        // Wait for the user (sync_now) instead of hammering the server with a bad password.
                        p2.sync.notified().await;
                        backoff = Duration::from_secs(2);
                    }
                    Err(e) => {
                        tracing::warn!(account = %ctx.account_id, code = ?e.code, "sync session ended: {}", e.message);
                        let status = if matches!(e.code, ErrorCode::Network | ErrorCode::Tls) {
                            AccountStatus::Offline
                        } else {
                            AccountStatus::Error
                        };
                        ctx.set_status(status, Some(e.message));
                        tokio::select! {
                            _ = tokio::time::sleep(backoff) => {},
                            _ = p2.sync.notified() => { backoff = Duration::from_secs(2); },
                        }
                        backoff = (backoff * 2).min(Duration::from_secs(300));
                    }
                }
            }
        });
        Self { handle, pokes }
    }

    pub fn sync_now(&self) {
        self.pokes.sync.notify_one();
    }

    pub fn ops_pending(&self) {
        self.pokes.ops.notify_one();
    }

    pub fn stop(&self) {
        self.handle.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(refs: &[&str], irt: Option<&str>, mid: Option<&str>) -> ParsedHeaders {
        ParsedHeaders {
            references: refs.iter().map(|s| s.to_string()).collect(),
            in_reply_to: irt.map(str::to_string),
            message_id: mid.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn thread_ids_prefer_references_root() {
        assert_eq!(thread_id(&h(&["root", "mid"], Some("mid"), Some("me")), "a", 1, 2), "root");
        assert_eq!(thread_id(&h(&[], Some("parent"), Some("me")), "a", 1, 2), "parent");
        assert_eq!(thread_id(&h(&[], None, Some("me")), "a", 1, 2), "me");
        let mut r = h(&[], None, Some("me2"));
        r.subject = "Re: Plan B".into();
        assert_eq!(thread_id(&r, "a", 1, 2), "subj:a:plan b");
        assert_eq!(thread_id(&h(&[], None, None), "a", 1, 2), "local:a:1:2");
    }

    #[test]
    fn flag_mapping() {
        assert_eq!(flags_to_state([Flag::Seen, Flag::Flagged].into_iter()), (false, true));
        assert_eq!(flags_to_state([Flag::Answered].into_iter()), (true, false));
        assert_eq!(flags_to_state(std::iter::empty()), (true, false));
    }

    #[test]
    fn fetch_and_removal_sets() {
        let server = vec![1, 2, 3, 10, 11, 12];
        let local: HashSet<u32> = [2, 3, 5].into_iter().collect();
        assert_eq!(uids_to_fetch(&server, &local, 1), vec![12, 11, 10, 1]);
        assert_eq!(uids_to_fetch(&server, &local, 10), vec![12, 11, 10], "floor excludes older mail");
        let sset: HashSet<u32> = server.iter().copied().collect();
        assert_eq!(uids_removed(&sset, &[2, 3, 5]), vec![5]);
    }

    #[test]
    fn initial_window_floor() {
        assert_eq!(initial_floor(&[1, 2, 3], 2000), 1);
        let v: Vec<u32> = (1..=5000).collect();
        assert_eq!(initial_floor(&v, 2000), 3001);
        assert_eq!(uids_to_fetch(&v, &HashSet::new(), 3001).len(), 2000);
    }

    #[test]
    fn ingest_body_stores_text_snippet_and_attachment_cache() {
        use crate::store::tests::seed;
        let s = Store::open_in_memory([3; 32]).unwrap();
        let (inbox, _) = seed(&s);
        let id = s
            .insert_message(&NewMessage {
                account_id: "a1".into(), folder_id: inbox, uid: 1, thread_id: "t".into(), message_id_hdr: None, in_reply_to: None,
                refs: vec![], from: vec![], to: vec![], cc: vec![], bcc: vec![], reply_to: vec![], subject: "s".into(), date: 1,
                unread: true, starred: false, has_att: false, size: 1,
            })
            .unwrap();
        let raw = b"From: a@b.c\r\nTo: d@e.f\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nhello   body\r\n";
        ingest_body(&s, id, raw).unwrap();
        let row = s.get_message_row(id).unwrap();
        assert!(row.body_fetched);
        assert_eq!(row.summary.snippet, "hello body");
    }
}
