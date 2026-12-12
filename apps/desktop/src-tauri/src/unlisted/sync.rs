//! Sync engine for unlisted accounts: one tokio task per account (spawned through `AccountWorker::spawn_with`).
//! JMAP over the API gateway: Mailbox/get + Mailbox/changes, Email/query for the first window, then
//! Email/changes from the stored state strings. Push comes from `/jmap/events` (SSE) with reconnect and
//! backoff; polling continues underneath as the fallback. Message bodies and subjects are never logged.

use super::api::{pick_jmap_account, ApiClient};
use super::jmap::*;
use crate::error::{AppError, AppResult, ErrorCode};
use crate::store::{AttachmentRow, OutboxKind, Store};
use crate::sync::{Ctx, Pokes, ATTACHMENT_CACHE_LIMIT, PREFETCH};
use crate::types::*;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

/// How many of the newest messages are synced on the first pass.
pub const INITIAL_WINDOW: usize = 2000;
const POLL_WITH_PUSH: Duration = Duration::from_secs(120);
const POLL_WITHOUT_PUSH: Duration = Duration::from_secs(30);
const SSE_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
/// Inline images are fetched while a body is stored so `cid:` references render; at most this many per message.
const MAX_INLINE_FETCH: usize = 10;

struct AbortOnDrop(tokio::task::JoinHandle<()>);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Resolve (and cache in the sync state) the JMAP account id and the sender identity id.
pub async fn resolve(store: &Store, api: &ApiClient, account_id: &str, email: &str) -> AppResult<(String, Option<String>)> {
    let state = SyncState::parse(store.account_sync_json(account_id)?.as_deref());
    if let Some(a) = &state.jmap_account {
        return Ok((a.clone(), state.identity_id.clone()));
    }
    refresh_identity(store, api, account_id, email).await
}

pub async fn refresh_identity(store: &Store, api: &ApiClient, account_id: &str, email: &str) -> AppResult<(String, Option<String>)> {
    let session = api.session().await?;
    let account = pick_jmap_account(&session, email)?;
    let r = api.jmap(vec![identity_get(&account, "id")]).await?;
    let identity = r.get("id", "Identity/get").ok().and_then(|v| pick_identity(v, email)).map(|(id, _, _)| id);
    let mut state = SyncState::parse(store.account_sync_json(account_id)?.as_deref());
    state.jmap_account = Some(account.clone());
    state.identity_id = identity.clone();
    store.set_account_sync_json(account_id, Some(&state.to_json()))?;
    Ok((account, identity))
}

fn save_state(ctx: &Ctx, state: &SyncState) -> AppResult<()> {
    ctx.store.set_account_sync_json(&ctx.account_id, Some(&state.to_json()))
}

#[derive(Default)]
pub struct Batch {
    pub changed: HashSet<i64>,
    pub new_unread: u32,
}

#[allow(clippy::too_many_arguments)]
/// Upsert list-row emails. Messages with unsent local changes keep their local flags; a message that was
/// moved/deleted locally (pending op, no local row) is not resurrected before the op reaches the server.
pub fn ingest_emails(
    store: &Store,
    account_id: &str,
    jmap_account: &str,
    emails: &[JEmail],
    announce_new: bool,
    folders: &HashMap<String, i64>,
    inbox: Option<i64>,
    batch: &mut Batch,
) -> AppResult<Vec<i64>> {
    let pending = store.remote_ids_with_pending_ops(account_id)?;
    let mut ids = Vec::new();
    for e in emails {
        let Some(m) = to_message(e, account_id, jmap_account, folders) else { continue };
        let has_pending = pending.contains(&m.remote_id);
        if has_pending && store.message_by_remote(account_id, &m.remote_id)?.is_none() {
            continue;
        }
        let o = store.upsert_jmap_message(&m, !has_pending)?;
        ids.push(o.id);
        if o.changed {
            batch.changed.insert(m.folder_id);
        }
        if o.is_new && announce_new && m.unread && Some(m.folder_id) == inbox {
            batch.new_unread += 1;
        }
    }
    Ok(ids)
}

fn emit_batch(ctx: &Ctx, batch: &Batch) {
    if !batch.changed.is_empty() {
        let mut f: Vec<String> = batch.changed.iter().map(|i| i.to_string()).collect();
        f.sort();
        ctx.emit(AppEvent::MessagesChanged(MessagesChangedEvent { account_id: ctx.account_id.clone(), folder_ids: f }));
    }
    if batch.new_unread > 0 {
        ctx.emit(AppEvent::NewMail(NewMailEvent { account_id: ctx.account_id.clone(), count: batch.new_unread }));
    }
}

// ---------------- mailboxes ----------------

async fn sync_mailboxes(ctx: &Ctx, api: &ApiClient, account: &str, state: &mut SyncState) -> AppResult<bool> {
    let mut need_full = state.mailbox_state.is_none();
    if let Some(since) = state.mailbox_state.clone() {
        let r = api.jmap(vec![mailbox_changes(account, &since, "mc")]).await?;
        match r.get("mc", "Mailbox/changes") {
            Ok(v) => {
                let any = ["created", "updated", "destroyed"].iter().any(|k| !str_list(v, k).is_empty());
                let more = v.get("hasMoreChanges").and_then(Value::as_bool).unwrap_or(false);
                need_full = any || more;
                if !need_full {
                    state.mailbox_state = state_of(v, "newState").or(Some(since));
                }
            }
            Err(_) => need_full = true, // cannotCalculateChanges and friends: start over
        }
    }
    if !need_full {
        return Ok(false);
    }
    let r = api.jmap(vec![mailbox_get(account, "mb")]).await?;
    let v = r.get("mb", "Mailbox/get")?;
    let boxes = parse_mailboxes(v);
    if boxes.is_empty() {
        return Err(AppError::server("the mail server returned no folders"));
    }
    let mut keep = Vec::new();
    for (rid, path, name, role) in mailbox_paths(&boxes) {
        ctx.store.upsert_folder_remote(&ctx.account_id, &rid, &path, &name, role)?;
        keep.push(rid);
    }
    ctx.store.retain_folders_remote(&ctx.account_id, &keep)?;
    state.mailbox_state = state_of(v, "state");
    Ok(true)
}

// ---------------- emails ----------------

async fn initial_sync(ctx: &Ctx, api: &ApiClient, account: &str, state: &mut SyncState) -> AppResult<()> {
    let folders = ctx.store.folder_remote_map(&ctx.account_id)?;
    let inbox = ctx.store.folder_by_role(&ctx.account_id, Role::Inbox)?;
    let inbox_id = inbox.as_ref().map(|f| f.id);
    let mut position = 0usize;
    let mut email_state: Option<String> = None;
    let mut batch = Batch::default();
    loop {
        let mut calls = Vec::new();
        if email_state.is_none() {
            calls.push(email_state_call(account));
        }
        calls.extend(query_and_get(account, "p", position, MAX_LIMIT));
        let r = api.jmap(calls).await?;
        if email_state.is_none() {
            email_state = state_of(r.get("st", "Email/get")?, "state");
        }
        let q = r.get("p-q", "Email/query")?;
        let n = str_list(q, "ids").len();
        let total = q.get("total").and_then(Value::as_u64).unwrap_or(0).min(INITIAL_WINDOW as u64) as u32;
        let emails = parse_emails(r.get("p-g", "Email/get")?);
        ingest_emails(&ctx.store, &ctx.account_id, account, &emails, false, &folders, inbox_id, &mut batch)?;
        position += n;
        ctx.emit(AppEvent::SyncProgress(SyncProgressEvent {
            account_id: ctx.account_id.clone(),
            folder_id: inbox_id.map(|i| i.to_string()).unwrap_or_else(|| "0".into()),
            done: (position as u32).min(total.max(position as u32)),
            total: total.max(position as u32),
        }));
        if n < MAX_LIMIT || position >= INITIAL_WINDOW {
            break;
        }
    }
    state.email_state = Some(email_state.ok_or_else(|| AppError::server("the mail server returned no mail state"))?);
    save_state(ctx, state)?;
    emit_batch(ctx, &batch);
    Ok(())
}

async fn sync_changes(ctx: &Ctx, api: &ApiClient, account: &str, state: &mut SyncState) -> AppResult<()> {
    let mut batch = Batch::default();
    loop {
        let since = state.email_state.clone().ok_or_else(|| AppError::internal("no email state"))?;
        let r = api.jmap(vec![email_changes(account, &since, "ec")]).await?;
        let v = match r.get("ec", "Email/changes") {
            Ok(v) => v,
            Err(e) => {
                if r.error_type("ec").as_deref() == Some("cannotCalculateChanges") {
                    tracing::info!("server cannot calculate changes: resyncing the account");
                    ctx.store.clear_account_messages(&ctx.account_id)?;
                    state.email_state = None;
                    initial_sync(ctx, api, account, state).await?;
                    return Ok(());
                }
                return Err(e);
            }
        };
        let mut want = str_list(v, "created");
        want.extend(str_list(v, "updated"));
        let destroyed = str_list(v, "destroyed");
        let more = v.get("hasMoreChanges").and_then(Value::as_bool).unwrap_or(false);
        let new_state = state_of(v, "newState").unwrap_or(since);
        let folders = ctx.store.folder_remote_map(&ctx.account_id)?;
        let inbox_id = ctx.store.folder_by_role(&ctx.account_id, Role::Inbox)?.map(|f| f.id);
        for chunk in want.chunks(100) {
            let r = api.jmap(vec![email_summary_get(account, chunk, "eg")]).await?;
            let emails = parse_emails(r.get("eg", "Email/get")?);
            ingest_emails(&ctx.store, &ctx.account_id, account, &emails, true, &folders, inbox_id, &mut batch)?;
        }
        if !destroyed.is_empty() {
            batch.changed.extend(ctx.store.delete_by_remote(&ctx.account_id, &destroyed)?);
        }
        state.email_state = Some(new_state);
        save_state(ctx, state)?;
        if !more {
            break;
        }
    }
    emit_batch(ctx, &batch);
    Ok(())
}

fn email_state_call(account: &str) -> Value {
    email_state(account, "st")
}

// ---------------- bodies ----------------

/// Store the body, attachment list and (small) inline images of a detail `Email/get` result.
pub async fn ingest_detail(store: &Store, api: &ApiClient, jmap_account: &str, local_id: i64, e: &JEmail) -> AppResult<()> {
    let d = parse_detail(e);
    let mut rows = Vec::new();
    let mut fetched = 0;
    for a in &d.attachments {
        let mut data = None;
        if a.inline && a.size as usize <= ATTACHMENT_CACHE_LIMIT && fetched < MAX_INLINE_FETCH {
            fetched += 1;
            data = api.download(jmap_account, &a.blob_id, &a.filename).await.ok().filter(|b| b.len() <= ATTACHMENT_CACHE_LIMIT);
        }
        rows.push(AttachmentRow {
            id: 0,
            idx: a.idx,
            filename: a.filename.clone(),
            mime: a.media_type.clone(),
            size: a.size.min(u32::MAX as u64) as u32,
            inline: a.inline,
            content_id: a.content_id.clone(),
            data,
            blob_id: Some(a.blob_id.clone()),
        });
    }
    let basis = d.text.clone().or_else(|| e.preview.clone()).unwrap_or_default();
    let snippet = crate::mime::make_snippet(&basis);
    store.store_body(local_id, d.text.as_deref(), d.html.as_deref(), &snippet, &rows)
}

async fn prefetch_bodies(ctx: &Ctx, api: &ApiClient, account: &str) -> AppResult<u32> {
    let Some(inbox) = ctx.store.folder_by_role(&ctx.account_id, Role::Inbox)? else { return Ok(0) };
    let todo = ctx.store.remote_without_body(inbox.id, PREFETCH)?;
    let mut n = 0;
    for chunk in todo.chunks(10) {
        let ids: Vec<String> = chunk.iter().map(|(_, r)| r.clone()).collect();
        let r = api.jmap(vec![email_detail_get(account, &ids, "bd")]).await?;
        let emails = parse_emails(r.get("bd", "Email/get")?);
        for e in &emails {
            if let Some((local, _)) = chunk.iter().find(|(_, r)| *r == e.id) {
                if ingest_detail(&ctx.store, api, account, *local, e).await.is_ok() {
                    n += 1;
                }
            }
        }
    }
    Ok(n)
}

// ---------------- outbox ----------------

/// Send queued flag changes, moves and deletes. Network/auth failures keep the queue; a refusal by the
/// server (e.g. the message is already gone) drops the operation instead of retrying forever.
pub async fn process_outbox(ctx: &Ctx, api: &ApiClient, account: &str) -> AppResult<bool> {
    let ops = ctx.store.pending_ops(&ctx.account_id)?;
    if ops.is_empty() {
        return Ok(false);
    }
    let mut patches: HashMap<String, serde_json::Map<String, Value>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut destroy: Vec<String> = Vec::new();
    let mut op_ids = Vec::new();
    for op in &ops {
        op_ids.push(op.id);
        let Some(rid) = op.remote_id.clone() else { continue };
        if !order.contains(&rid) {
            order.push(rid.clone());
        }
        let p = patches.entry(rid.clone()).or_default();
        match &op.kind {
            OutboxKind::SetSeen(seen) => {
                let (k, v) = keyword_patch("$seen", *seen);
                p.insert(k, v);
            }
            OutboxKind::SetFlagged(on) => {
                let (k, v) = keyword_patch("$flagged", *on);
                p.insert(k, v);
            }
            OutboxKind::Move(dest) | OutboxKind::Delete(Some(dest)) => {
                p.insert("mailboxIds".into(), serde_json::json!({ dest: true }));
            }
            OutboxKind::Delete(None) => destroy.push(rid),
        }
    }
    for rid in &destroy {
        patches.remove(rid);
    }
    for chunk in order.chunks(50) {
        let upd: HashMap<String, serde_json::Map<String, Value>> =
            chunk.iter().filter_map(|r| patches.get(r).map(|p| (r.clone(), p.clone()))).collect();
        let dst: Vec<String> = destroy.iter().filter(|r| chunk.contains(r)).cloned().collect();
        let mut calls = Vec::new();
        if !upd.is_empty() {
            calls.push(email_set_update(account, "u", &upd));
        }
        if !dst.is_empty() {
            calls.push(email_destroy(account, "d", &dst));
        }
        if calls.is_empty() {
            continue;
        }
        let r = api.jmap(calls).await?;
        for (call, field) in [("u", "notUpdated"), ("d", "notDestroyed")] {
            if !r.has(call) {
                continue;
            }
            match r.get(call, "Email/set") {
                Ok(v) => {
                    if let Some(m) = v.get(field).and_then(Value::as_object) {
                        for (id, err) in m {
                            tracing::warn!(email = %id, "server refused a change: {}", super::api::set_error_message(err));
                        }
                    }
                }
                Err(e) => tracing::warn!("server refused queued changes: {}", e.message),
            }
        }
    }
    for id in op_ids {
        ctx.store.complete_op(id)?;
    }
    Ok(true)
}

// ---------------- cycle and loop ----------------

async fn sync_cycle(ctx: &Ctx, api: &ApiClient, account: &str) -> AppResult<()> {
    let mut state = SyncState::parse(ctx.store.account_sync_json(&ctx.account_id)?.as_deref());
    process_outbox(ctx, api, account).await?;
    let first = state.email_state.is_none();
    if first {
        ctx.set_status(AccountStatus::Syncing, None);
    }
    if sync_mailboxes(ctx, api, account, &mut state).await? {
        save_state(ctx, &state)?;
        ctx.emit(AppEvent::MessagesChanged(MessagesChangedEvent { account_id: ctx.account_id.clone(), folder_ids: vec![] }));
    }
    if state.email_state.is_none() {
        initial_sync(ctx, api, account, &mut state).await?;
    } else {
        sync_changes(ctx, api, account, &mut state).await?;
    }
    match prefetch_bodies(ctx, api, account).await {
        Ok(n) if n > 0 => {
            if let Some(inbox) = ctx.store.folder_by_role(&ctx.account_id, Role::Inbox)? {
                ctx.emit(AppEvent::MessagesChanged(MessagesChangedEvent {
                    account_id: ctx.account_id.clone(),
                    folder_ids: vec![inbox.id.to_string()],
                }));
            }
        }
        Ok(_) => {}
        Err(e) if matches!(e.code, ErrorCode::Network | ErrorCode::Tls | ErrorCode::AuthFailed) => return Err(e),
        Err(e) => tracing::warn!("prefetch failed: {}", e.message),
    }
    ctx.store.touch_last_sync(&ctx.account_id)?;
    ctx.set_status(AccountStatus::Ok, None);
    Ok(())
}

/// One connected stretch of the sync loop; returns an error when the session has to be re-established.
pub async fn run_session(ctx: Ctx, pokes: Pokes, api: Arc<ApiClient>) -> AppResult<()> {
    let row = ctx.store.get_account_row(&ctx.account_id)?;
    if !api.has_cookie() {
        return Err(AppError::new(ErrorCode::AuthFailed, "not signed in"));
    }
    ctx.set_status(AccountStatus::Syncing, None);
    let (account, _) = refresh_identity(&ctx.store, &api, &ctx.account_id, &row.email).await?;
    let wake = Arc::new(Notify::new());
    let open = Arc::new(AtomicBool::new(false));
    let _push = AbortOnDrop(tokio::spawn(push_loop(api.clone(), account.clone(), wake.clone(), open.clone())));
    sync_cycle(&ctx, &api, &account).await?;
    loop {
        let poll = if open.load(Ordering::Relaxed) { POLL_WITH_PUSH } else { POLL_WITHOUT_PUSH };
        tokio::select! {
            _ = tokio::time::sleep(poll) => {}
            _ = wake.notified() => {}
            _ = pokes.sync.notified() => {}
            _ = pokes.ops.notified() => {}
        }
        sync_cycle(&ctx, &api, &account).await?;
    }
}

/// Server push: `GET /jmap/events` (SSE). A `state` event only means "something changed"; the answer
/// always comes from Email/changes. Reconnects with exponential backoff; polling covers the gaps.
async fn push_loop(api: Arc<ApiClient>, account: String, wake: Arc<Notify>, open: Arc<AtomicBool>) {
    use futures::StreamExt;
    let mut backoff = Duration::from_secs(1);
    loop {
        match api.events(&account).await {
            Ok(resp) => {
                open.store(true, Ordering::Relaxed);
                backoff = Duration::from_secs(1);
                wake.notify_one(); // catch up on anything missed while the stream was down
                let mut parser = SseParser::default();
                let mut stream = resp.bytes_stream();
                'read: while let Ok(Some(Ok(chunk))) = tokio::time::timeout(SSE_IDLE_TIMEOUT, stream.next()).await {
                            for (event, _) in parser.push(&chunk) {
                                match event.as_str() {
                                    "state" => wake.notify_one(),
                                    "closed" | "unavailable" => break 'read,
                                    _ => {}
                                }
                            }
                } // end of stream, read error or no heartbeat
                open.store(false, Ordering::Relaxed);
            }
            Err(e) => {
                open.store(false, Ordering::Relaxed);
                tracing::info!(code = ?e.code, "push stream unavailable: {}", e.message);
                if e.code == ErrorCode::AuthFailed {
                    backoff = Duration::from_secs(60);
                }
            }
        }
        let jitter = Duration::from_millis(rand::random::<u64>() % 500);
        tokio::time::sleep(backoff + jitter).await;
        backoff = (backoff * 2).min(Duration::from_secs(60));
    }
}
