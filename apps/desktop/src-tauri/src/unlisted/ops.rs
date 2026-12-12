//! On-demand operations of unlisted accounts (the sync loop lives in `sync.rs`): message bodies, attachments,
//! drafts, sending and thread completion. All of them go through the API gateway.

use super::api::{set_error_message, ApiClient};
use super::jmap::*;
use super::sync::{ingest_detail, ingest_emails, resolve, Batch};
use crate::error::{AppError, AppResult, ErrorCode};
use crate::store::{AccountRow, AttachmentRow, MessageRow, Store};
use crate::types::*;
use serde_json::Value;

/// Reply headers of the message being answered, in JMAP msg-id form.
#[derive(Debug, Clone, Default)]
pub struct ReplyInfo {
    pub in_reply_to: Vec<String>,
    pub references: Vec<String>,
}

/// (name, mime type, bytes) as produced by `Mail::load_attachments`.
pub type FileData = (String, String, Vec<u8>);

pub async fn fetch_body(store: &Store, api: &ApiClient, row: &AccountRow, local_id: i64, remote_id: &str) -> AppResult<()> {
    let (account, _) = resolve(store, api, &row.id, &row.email).await?;
    let r = api.jmap(vec![email_detail_get(&account, &[remote_id.to_string()], "bd")]).await?;
    let emails = parse_emails(r.get("bd", "Email/get")?);
    let e = emails.iter().find(|e| e.id == remote_id).ok_or_else(|| AppError::not_found("message no longer on the server"))?;
    ingest_detail(store, api, &account, local_id, e).await
}

pub async fn attachment_data(store: &Store, api: &ApiClient, row: &AccountRow, att: &AttachmentRow) -> AppResult<Vec<u8>> {
    if let Some(d) = &att.data {
        return Ok(d.clone());
    }
    let blob = att.blob_id.as_deref().ok_or_else(|| AppError::not_found("attachment not found on the server"))?;
    let (account, _) = resolve(store, api, &row.id, &row.email).await?;
    api.download(&account, blob, &att.filename).await
}

async fn upload_all(api: &ApiClient, account: &str, files: Vec<FileData>) -> AppResult<Vec<(String, String, String)>> {
    let mut out = Vec::new();
    for (name, mime, data) in files {
        let ty = bare_media_type(&mime);
        let up = api.upload(account, data, &ty).await?;
        out.push((up.blob_id, ty, name));
    }
    Ok(out)
}

fn sender(row: &AccountRow) -> Address {
    Address { name: Some(row.display_name.clone()).filter(|n| n != &row.email && !n.trim().is_empty()), email: row.email.clone() }
}

fn folder_remote(store: &Store, account_id: &str, role: Role) -> AppResult<String> {
    store
        .folder_by_role(account_id, role)?
        .and_then(|f| f.remote_id)
        .ok_or_else(|| AppError::invalid(format!("this account has no {} folder (wait for the first sync)", role.as_str())))
}

/// Save (or replace) a draft in the Drafts mailbox and return its local id.
pub async fn save_draft(
    store: &Store,
    api: &ApiClient,
    row: &AccountRow,
    draft: &Draft,
    files: Vec<FileData>,
    reply: ReplyInfo,
    previous: Option<(i64, String)>,
) -> AppResult<i64> {
    let drafts = folder_remote(store, &row.id, Role::Drafts)?;
    let (account, _) = resolve(store, api, &row.id, &row.email).await?;
    let atts = upload_all(api, &account, files).await?;
    let from = sender(row);
    let content = Content {
        from: &from,
        to: &draft.to,
        cc: &draft.cc,
        bcc: &draft.bcc,
        subject: &draft.subject,
        text: &draft.text,
        html: draft.html.as_deref().filter(|h| !h.trim().is_empty()),
        attachments: &atts,
        in_reply_to: reply.in_reply_to,
        references: reply.references,
    };
    let prev_remote = previous.as_ref().map(|(_, r)| r.as_str());
    let r = api.jmap(vec![save_draft_call(&account, "save", &content, &drafts, prev_remote)]).await?;
    let v = r.get("save", "Email/set")?;
    let Some(new_id) = v.get("created").and_then(|c| c.get("d")).and_then(|d| d.get("id")).and_then(Value::as_str) else {
        let msg = set_failure(v, "notCreated", "d").unwrap_or_else(|| "the server did not save the draft".into());
        return Err(AppError::server(msg));
    };
    let new_id = new_id.to_string();
    if let Some((local_old, remote_old)) = &previous {
        let gone = v.get("destroyed").and_then(Value::as_array).is_some_and(|d| d.iter().any(|x| x.as_str() == Some(remote_old)));
        if gone {
            let _ = store.delete_message_local(*local_old);
        }
    }
    let folders = store.folder_remote_map(&row.id)?;
    let r = api.jmap(vec![email_summary_get(&account, std::slice::from_ref(&new_id), "g")]).await?;
    let emails = parse_emails(r.get("g", "Email/get")?);
    let mut batch = Batch::default();
    ingest_emails(store, &row.id, &account, &emails, false, &folders, None, &mut batch)?;
    store
        .message_by_remote(&row.id, &new_id)?
        .ok_or_else(|| AppError::server("draft was saved but could not be found afterwards"))
}

#[allow(clippy::too_many_arguments)]
/// Send through the API (`Email/set` + `EmailSubmission/set`, exactly as the web client does). `Ok` only after
/// the submission was accepted. `key` is the idempotency key (`$pm-idem-<key>`).
pub async fn send(
    store: &Store,
    api: &ApiClient,
    row: &AccountRow,
    draft: &Draft,
    files: Vec<FileData>,
    reply: ReplyInfo,
    key: &str,
    old_draft_remote: Option<&str>,
) -> AppResult<()> {
    let drafts = folder_remote(store, &row.id, Role::Drafts)?;
    let sent = folder_remote(store, &row.id, Role::Sent)?;
    let (account, identity) = resolve(store, api, &row.id, &row.email).await?;
    let identity = identity.ok_or_else(|| AppError::server("no sender identity is available for this mailbox"))?;
    let from = sender(row);
    let probe = Content {
        from: &from, to: &draft.to, cc: &draft.cc, bcc: &draft.bcc, subject: "", text: "", html: None, attachments: &[],
        in_reply_to: vec![], references: vec![],
    };
    let n = distinct_recipients(&probe);
    if n == 0 {
        return Err(AppError::invalid("add at least one recipient"));
    }
    if n > MAX_RECIPIENTS {
        return Err(AppError::invalid(format!("a message can have at most {MAX_RECIPIENTS} recipients (To, Cc and Bcc together)")));
    }
    let atts = upload_all(api, &account, files).await?;
    let content = Content {
        from: &from,
        to: &draft.to,
        cc: &draft.cc,
        bcc: &draft.bcc,
        subject: &draft.subject,
        text: &draft.text,
        html: draft.html.as_deref().filter(|h| !h.trim().is_empty()),
        attachments: &atts,
        in_reply_to: reply.in_reply_to,
        references: reply.references,
    };
    let res = api.jmap(send_calls(&account, &content, &identity, &drafts, &sent, key)).await;
    let r = match res {
        Ok(r) => r,
        // The server already took this idempotency key: an earlier attempt went through.
        Err(e) if e.message.starts_with("duplicate_submission") => {
            cleanup_old_draft(api, &account, old_draft_remote).await;
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    let created = r.get("send-e", "Email/set")?;
    let Some(email_id) = created.get("created").and_then(|c| c.get("m")).and_then(|m| m.get("id")).and_then(Value::as_str) else {
        let msg = created.get("notCreated").and_then(|n| n.get("m")).map(set_error_message).unwrap_or_else(|| "the server did not accept the message".into());
        return Err(AppError::server(msg));
    };
    let email_id = email_id.to_string();
    let submitted = match r.get("send-s", "EmailSubmission/set") {
        Ok(v) if v.get("created").and_then(|c| c.get("s")).is_some() => Ok(()),
        Ok(v) => Err(AppError::server(v.get("notCreated").and_then(|n| n.get("s")).map(set_error_message).unwrap_or_else(|| "the mail server did not accept the message".into()))),
        Err(e) => Err(e),
    };
    if let Err(e) = submitted {
        // The copy created for sending must not linger as a second draft.
        let _ = api.jmap(vec![email_destroy(&account, "x", &[email_id])]).await;
        return Err(e);
    }
    cleanup_old_draft(api, &account, old_draft_remote).await;
    Ok(())
}

async fn cleanup_old_draft(api: &ApiClient, account: &str, old: Option<&str>) {
    if let Some(old) = old {
        if let Err(e) = api.jmap(vec![email_destroy(account, "x", &[old.to_string()])]).await {
            tracing::info!("could not remove the sent draft: {}", e.message);
        }
    }
}

/// Make sure every message of the conversation is in the local store (best effort; the window of the first
/// sync may not include older members). `thread_key` is `jmap:<account>:<threadId>`.
pub async fn complete_thread(store: &Store, api: &ApiClient, row: &AccountRow, thread_key: &str) -> AppResult<()> {
    let mut it = thread_key.splitn(3, ':');
    let (Some("jmap"), Some(account), Some(thread)) = (it.next(), it.next(), it.next()) else { return Ok(()) };
    let r = api.jmap(vec![thread_get(account, thread, "t")]).await?;
    let v = r.get("t", "Thread/get")?;
    let ids: Vec<String> = v
        .get("list")
        .and_then(Value::as_array)
        .and_then(|l| l.first())
        .map(|t| str_list(t, "emailIds"))
        .unwrap_or_default();
    let mut missing = Vec::new();
    for id in ids.into_iter().take(MAX_LIMIT) {
        if store.message_by_remote(&row.id, &id)?.is_none() {
            missing.push(id);
        }
    }
    if missing.is_empty() {
        return Ok(());
    }
    let folders = store.folder_remote_map(&row.id)?;
    let r = api.jmap(vec![email_summary_get(account, &missing, "g")]).await?;
    let emails = parse_emails(r.get("g", "Email/get")?);
    ingest_emails(store, &row.id, account, &emails, false, &folders, None, &mut Batch::default())?;
    Ok(())
}

/// JMAP-form reply headers from the local row of the message being answered.
pub fn reply_info(original: &MessageRow) -> ReplyInfo {
    let mut references = original.refs.clone();
    let mut in_reply_to = vec![];
    if let Some(m) = &original.message_id_hdr {
        in_reply_to.push(m.clone());
        references.push(m.clone());
    }
    ReplyInfo { in_reply_to, references }
}

/// Network-level failures mean the outcome of a send is unknown, so the idempotency key must be kept.
pub fn outcome_unknown(e: &AppError) -> bool {
    matches!(e.code, ErrorCode::Network | ErrorCode::Tls) || (e.code == ErrorCode::Server && e.message.starts_with("The mail server answered 5"))
}
