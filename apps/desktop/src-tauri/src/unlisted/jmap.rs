//! JMAP request builders and response parsers for the unlisted API gateway. Pure functions (no I/O) so they
//! can be unit-tested with recorded JSON. Request shapes mirror `apps/web/src/mail/jmap/builders.ts`, which
//! already works against the production gateway (method allowlist, header rules, msg-id rules, no Email/import).

use crate::store::JmapMessage;
use crate::types::{Address, Role};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

pub const MAX_LIMIT: usize = 200;
pub const MAX_BODY_BYTES: u64 = 1_048_576;
pub const IDEMPOTENCY_PREFIX: &str = "$pm-idem-";
/// Gateway cap on recipients (distinct envelope addresses) per request.
pub const MAX_RECIPIENTS: usize = 50;

pub const LIST_PROPERTIES: [&str; 17] = [
    "id", "threadId", "mailboxIds", "keywords", "from", "to", "cc", "bcc", "replyTo", "subject", "receivedAt", "preview",
    "hasAttachment", "size", "messageId", "inReplyTo", "references",
];
pub const BODY_PROPERTIES: [&str; 8] = ["partId", "blobId", "size", "type", "name", "charset", "disposition", "cid"];

/// Local sync state of an unlisted account (stored as JSON in `accounts.sync_json`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncState {
    pub email_state: Option<String>,
    pub mailbox_state: Option<String>,
    /// JMAP account id (the mailbox UUID) and sender identity, cached after the first session.
    pub jmap_account: Option<String>,
    pub identity_id: Option<String>,
}

impl SyncState {
    pub fn parse(s: Option<&str>) -> Self {
        s.and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default()
    }
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".into())
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct JAddr {
    pub name: Option<String>,
    pub email: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JPart {
    pub part_id: Option<String>,
    pub blob_id: Option<String>,
    pub size: u64,
    #[serde(rename = "type")]
    pub media_type: String,
    pub name: Option<String>,
    pub disposition: Option<String>,
    pub cid: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct JBodyValue {
    pub value: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JEmail {
    pub id: String,
    pub thread_id: String,
    pub mailbox_ids: HashMap<String, bool>,
    pub keywords: HashMap<String, bool>,
    pub from: Option<Vec<JAddr>>,
    pub to: Option<Vec<JAddr>>,
    pub cc: Option<Vec<JAddr>>,
    pub bcc: Option<Vec<JAddr>>,
    pub reply_to: Option<Vec<JAddr>>,
    pub subject: Option<String>,
    pub received_at: Option<String>,
    pub preview: Option<String>,
    pub has_attachment: bool,
    pub size: u64,
    pub message_id: Option<Vec<String>>,
    pub in_reply_to: Option<Vec<String>>,
    pub references: Option<Vec<String>>,
    pub attachments: Option<Vec<JPart>>,
    pub text_body: Option<Vec<JPart>>,
    pub html_body: Option<Vec<JPart>>,
    pub body_values: Option<HashMap<String, JBodyValue>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JMailbox {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub role: Option<String>,
}

pub fn call(name: &str, args: Value, id: &str) -> Value {
    json!([name, args, id])
}

fn clamp_limit(n: usize) -> usize {
    n.clamp(1, MAX_LIMIT)
}

pub fn mailbox_get(account: &str, id: &str) -> Value {
    call("Mailbox/get", json!({ "accountId": account, "ids": null, "properties": ["id", "name", "parentId", "role", "sortOrder"] }), id)
}

pub fn mailbox_changes(account: &str, since: &str, id: &str) -> Value {
    call("Mailbox/changes", json!({ "accountId": account, "sinceState": since, "maxChanges": MAX_LIMIT }), id)
}

pub fn identity_get(account: &str, id: &str) -> Value {
    call("Identity/get", json!({ "accountId": account, "ids": null, "properties": ["id", "name", "email"] }), id)
}

/// Email state without transferring any message.
pub fn email_state(account: &str, id: &str) -> Value {
    call("Email/get", json!({ "accountId": account, "ids": [], "properties": ["id"] }), id)
}

pub fn email_changes(account: &str, since: &str, id: &str) -> Value {
    call("Email/changes", json!({ "accountId": account, "sinceState": since, "maxChanges": 100 }), id)
}

/// `Email/query` (newest first) + `Email/get` linked by a back-reference. Call ids `{tag}-q` and `{tag}-g`.
pub fn query_and_get(account: &str, tag: &str, position: usize, limit: usize) -> Vec<Value> {
    vec![
        call(
            "Email/query",
            json!({
                "accountId": account,
                "sort": [{ "property": "receivedAt", "isAscending": false }],
                "position": position,
                "limit": clamp_limit(limit),
                "calculateTotal": true,
            }),
            &format!("{tag}-q"),
        ),
        call(
            "Email/get",
            json!({
                "accountId": account,
                "#ids": { "resultOf": format!("{tag}-q"), "name": "Email/query", "path": "/ids" },
                "properties": LIST_PROPERTIES,
            }),
            &format!("{tag}-g"),
        ),
    ]
}

pub fn email_summary_get(account: &str, ids: &[String], id: &str) -> Value {
    let ids: Vec<&String> = ids.iter().take(MAX_LIMIT).collect();
    call("Email/get", json!({ "accountId": account, "ids": ids, "properties": LIST_PROPERTIES }), id)
}

pub fn email_detail_get(account: &str, ids: &[String], id: &str) -> Value {
    let ids: Vec<&String> = ids.iter().take(MAX_LIMIT).collect();
    let mut props: Vec<&str> = LIST_PROPERTIES.to_vec();
    props.extend(["sentAt", "attachments", "textBody", "htmlBody", "bodyValues"]);
    call(
        "Email/get",
        json!({
            "accountId": account,
            "ids": ids,
            "properties": props,
            "bodyProperties": BODY_PROPERTIES,
            "fetchTextBodyValues": true,
            "fetchHTMLBodyValues": true,
            "maxBodyValueBytes": MAX_BODY_BYTES,
        }),
        id,
    )
}

pub fn thread_get(account: &str, thread: &str, id: &str) -> Value {
    call("Thread/get", json!({ "accountId": account, "ids": [thread] }), id)
}

// ---------------- parsing ----------------

fn addrs(l: &Option<Vec<JAddr>>) -> Vec<Address> {
    l.iter()
        .flatten()
        .filter_map(|a| {
            let email = a.email.trim().to_string();
            (!email.is_empty()).then(|| Address { name: a.name.as_ref().map(|n| n.trim().to_string()).filter(|n| !n.is_empty()), email })
        })
        .collect()
}

pub fn parse_emails(v: &Value) -> Vec<JEmail> {
    v.get("list")
        .and_then(Value::as_array)
        .map(|l| l.iter().filter_map(|e| serde_json::from_value::<JEmail>(e.clone()).ok()).filter(|e| !e.id.is_empty()).collect())
        .unwrap_or_default()
}

pub fn parse_mailboxes(v: &Value) -> Vec<JMailbox> {
    v.get("list")
        .and_then(Value::as_array)
        .map(|l| l.iter().filter_map(|e| serde_json::from_value::<JMailbox>(e.clone()).ok()).filter(|m| !m.id.is_empty()).collect())
        .unwrap_or_default()
}

pub fn str_list(v: &Value, key: &str) -> Vec<String> {
    v.get(key).and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

pub fn state_of(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_string)
}

pub fn role_of(r: Option<&str>) -> Option<Role> {
    Role::parse(r?)
}

/// `(remote id, display path, name, role)` for every mailbox; the path joins the parent names with `/`.
pub fn mailbox_paths(boxes: &[JMailbox]) -> Vec<(String, String, String, Option<Role>)> {
    let by_id: HashMap<&str, &JMailbox> = boxes.iter().map(|m| (m.id.as_str(), m)).collect();
    boxes
        .iter()
        .map(|m| {
            let mut parts = vec![m.name.clone()];
            let mut cur = m.parent_id.as_deref();
            let mut guard = 0;
            while let Some(p) = cur {
                guard += 1;
                let Some(parent) = by_id.get(p) else { break };
                if guard > 16 {
                    break;
                }
                parts.push(parent.name.clone());
                cur = parent.parent_id.as_deref();
            }
            parts.reverse();
            (m.id.clone(), parts.join("/"), m.name.clone(), role_of(m.role.as_deref()))
        })
        .collect()
}

/// RFC 3339 -> unix seconds.
pub fn parse_time(s: Option<&str>) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s?).ok().map(|d| d.timestamp())
}

/// Folder of an email: the mailbox with the lowest local id among those it is in.
pub fn pick_folder(e: &JEmail, folders: &HashMap<String, i64>) -> Option<i64> {
    e.mailbox_ids.iter().filter(|(_, on)| **on).filter_map(|(m, _)| folders.get(m).copied()).min()
}

pub fn thread_key(jmap_account: &str, thread_id: &str) -> String {
    format!("jmap:{jmap_account}:{thread_id}")
}

/// List-row mapping. `None` when the email is in no known mailbox.
pub fn to_message(e: &JEmail, local_account: &str, jmap_account: &str, folders: &HashMap<String, i64>) -> Option<JmapMessage> {
    let folder_id = pick_folder(e, folders)?;
    let kw = |k: &str| e.keywords.get(k).copied().unwrap_or(false);
    Some(JmapMessage {
        account_id: local_account.to_string(),
        folder_id,
        remote_id: e.id.clone(),
        thread_id: thread_key(jmap_account, if e.thread_id.is_empty() { &e.id } else { &e.thread_id }),
        message_id_hdr: e.message_id.as_ref().and_then(|m| m.first().cloned()),
        in_reply_to: e.in_reply_to.as_ref().and_then(|m| m.first().cloned()),
        refs: e.references.clone().unwrap_or_default(),
        from: addrs(&e.from),
        to: addrs(&e.to),
        cc: addrs(&e.cc),
        bcc: addrs(&e.bcc),
        reply_to: addrs(&e.reply_to),
        subject: e.subject.clone().unwrap_or_default().trim().to_string(),
        snippet: crate::mime::make_snippet(e.preview.as_deref().unwrap_or("")),
        date: parse_time(e.received_at.as_deref()).unwrap_or_else(|| chrono::Utc::now().timestamp()),
        unread: !kw("$seen"),
        starred: kw("$flagged"),
        has_att: e.has_attachment,
        size: e.size.min(u32::MAX as u64) as u32,
    })
}

#[derive(Debug, Clone, Default)]
pub struct DetailBody {
    pub text: Option<String>,
    pub html: Option<String>,
    pub attachments: Vec<DetailAttachment>,
}

#[derive(Debug, Clone)]
pub struct DetailAttachment {
    pub idx: usize,
    pub blob_id: String,
    pub filename: String,
    pub media_type: String,
    pub size: u64,
    pub inline: bool,
    pub content_id: Option<String>,
}

fn joined(parts: &Option<Vec<JPart>>, values: &Option<HashMap<String, JBodyValue>>, media: &str, sep: &str) -> Option<String> {
    let values = values.as_ref()?;
    let out: Vec<&str> = parts
        .iter()
        .flatten()
        .filter(|p| p.media_type.eq_ignore_ascii_case(media))
        .filter_map(|p| values.get(p.part_id.as_deref()?).map(|v| v.value.as_str()))
        .collect();
    let s = out.join(sep);
    (!s.trim().is_empty()).then_some(s)
}

/// Bodies and attachment list of an `Email/get` detail result.
pub fn parse_detail(e: &JEmail) -> DetailBody {
    let text = joined(&e.text_body, &e.body_values, "text/plain", "\n");
    let html = joined(&e.html_body, &e.body_values, "text/html", "");
    let mut attachments = Vec::new();
    for (i, p) in e.attachments.iter().flatten().enumerate() {
        let Some(blob) = p.blob_id.clone() else { continue };
        let cid = p.cid.as_ref().map(|c| c.trim().trim_matches(['<', '>']).to_ascii_lowercase()).filter(|c| !c.is_empty());
        let named = p.name.as_ref().is_some_and(|n| !n.trim().is_empty());
        let disp_inline = p.disposition.as_deref().is_some_and(|d| d.eq_ignore_ascii_case("inline"));
        attachments.push(DetailAttachment {
            idx: i,
            blob_id: blob,
            filename: p.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| format!("attachment-{}", i + 1)),
            media_type: if p.media_type.is_empty() { "application/octet-stream".into() } else { p.media_type.to_ascii_lowercase() },
            size: p.size,
            inline: cid.is_some() && (disp_inline || !named),
            content_id: cid,
        });
    }
    DetailBody { text, html, attachments }
}

// ---------------- writing ----------------

/// JMAP-form msg-id (docs/API_MAIL.md): printable ASCII, no space/`<`/`>`, exactly one `@`, at most 250 chars.
pub fn is_valid_msg_id(v: &str) -> bool {
    v.len() <= 250
        && v.split('@').count() == 2
        && v.split('@').all(|s| !s.is_empty())
        && v.bytes().all(|b| (0x21..=0x7e).contains(&b) && b != b'<' && b != b'>')
}

pub fn filter_msg_ids(ids: impl IntoIterator<Item = String>) -> Vec<String> {
    ids.into_iter().map(|s| s.trim_matches(['<', '>']).to_string()).filter(|s| is_valid_msg_id(s)).collect()
}

/// The gateway refuses C0 controls (except TAB/CR/LF in body text), DEL, U+0085, U+2028 and U+2029.
pub fn clean_body_text(s: &str) -> String {
    s.chars()
        .filter_map(|c| match c {
            '\t' | '\r' | '\n' => Some(c),
            '\u{2028}' | '\u{2029}' | '\u{85}' => Some('\n'),
            c if c.is_control() => None,
            c => Some(c),
        })
        .collect()
}

/// For header-ish strings (subject, names, file names): drop every control character.
pub fn clean_header_text(s: &str) -> String {
    s.chars().map(|c| if matches!(c, '\u{2028}' | '\u{2029}' | '\u{85}') { ' ' } else { c }).filter(|c| !c.is_control()).collect()
}

/// A bare lower-case `type/subtype`, `application/octet-stream` when malformed.
pub fn bare_media_type(t: &str) -> String {
    let bare = t.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let ok = bare.len() <= 127
        && bare.split_once('/').is_some_and(|(a, b)| {
            let tok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "!#$&^_.+-".contains(c));
            tok(a) && tok(b) && !b.contains('/')
        });
    if ok {
        bare
    } else {
        "application/octet-stream".into()
    }
}

pub struct Content<'a> {
    pub from: &'a Address,
    pub to: &'a [Address],
    pub cc: &'a [Address],
    pub bcc: &'a [Address],
    pub subject: &'a str,
    pub text: &'a str,
    pub html: Option<&'a str>,
    /// (blob id, media type, file name)
    pub attachments: &'a [(String, String, String)],
    pub in_reply_to: Vec<String>,
    pub references: Vec<String>,
}

fn addr_json(a: &Address) -> Value {
    json!({ "name": a.name.as_ref().map(|n| clean_header_text(n)).filter(|n| !n.is_empty()), "email": a.email.trim() })
}

pub fn email_create_object(c: &Content, mailbox: &str, keywords: Value, include_bcc: bool) -> Value {
    let mut body_values = json!({ "text": { "value": clean_body_text(c.text) } });
    let mut o = json!({
        "mailboxIds": { mailbox: true },
        "keywords": keywords,
        "from": [addr_json(c.from)],
        "to": c.to.iter().map(addr_json).collect::<Vec<_>>(),
        "cc": c.cc.iter().map(addr_json).collect::<Vec<_>>(),
        "subject": clean_header_text(c.subject),
        "textBody": [{ "partId": "text", "type": "text/plain" }],
    });
    if let Some(h) = c.html {
        body_values["html"] = json!({ "value": clean_body_text(h) });
        o["htmlBody"] = json!([{ "partId": "html", "type": "text/html" }]);
    }
    o["bodyValues"] = body_values;
    if include_bcc && !c.bcc.is_empty() {
        o["bcc"] = Value::Array(c.bcc.iter().map(addr_json).collect());
    }
    let irt = filter_msg_ids(c.in_reply_to.clone());
    let refs = filter_msg_ids(c.references.clone());
    if !irt.is_empty() {
        o["inReplyTo"] = json!(irt);
    }
    if !refs.is_empty() {
        o["references"] = json!(refs);
    }
    if !c.attachments.is_empty() {
        o["attachments"] = Value::Array(
            c.attachments
                .iter()
                .map(|(blob, ty, name)| json!({ "blobId": blob, "type": bare_media_type(ty), "name": clean_header_text(name), "disposition": "attachment" }))
                .collect(),
        );
    }
    o
}

/// Autosave: create the new draft revision and destroy the previous one in the same call (call id `id`).
pub fn save_draft_call(account: &str, id: &str, c: &Content, drafts: &str, previous: Option<&str>) -> Value {
    let mut args = json!({
        "accountId": account,
        "create": { "d": email_create_object(c, drafts, json!({ "$draft": true, "$seen": true }), true) },
    });
    if let Some(p) = previous {
        args["destroy"] = json!([p]);
    }
    call("Email/set", args, id)
}

/// Literal envelope: Bcc recipients appear here only. Duplicates removed case-insensitively.
pub fn build_envelope(from: &str, c: &Content) -> Value {
    let mut seen = std::collections::HashSet::new();
    let mut rcpt = Vec::new();
    for a in c.to.iter().chain(c.cc).chain(c.bcc) {
        let e = a.email.trim();
        if seen.insert(e.to_ascii_lowercase()) {
            rcpt.push(json!({ "email": e, "parameters": null }));
        }
    }
    json!({ "mailFrom": { "email": from, "parameters": null }, "rcptTo": rcpt })
}

pub fn distinct_recipients(c: &Content) -> usize {
    c.to.iter().chain(c.cc).chain(c.bcc).map(|a| a.email.trim().to_ascii_lowercase()).collect::<std::collections::HashSet<_>>().len()
}

/// Create the final message (idempotency keyword) and submit it in one request; the server moves it from
/// Drafts to Sent on success. Call ids `send-e` and `send-s`.
pub fn send_calls(account: &str, c: &Content, identity: &str, drafts: &str, sent: &str, key: &str) -> Vec<Value> {
    let keywords = json!({ "$draft": true, "$seen": true, format!("{IDEMPOTENCY_PREFIX}{key}"): true });
    vec![
        call("Email/set", json!({ "accountId": account, "create": { "m": email_create_object(c, drafts, keywords, false) } }), "send-e"),
        call(
            "EmailSubmission/set",
            json!({
                "accountId": account,
                "create": { "s": { "identityId": identity, "emailId": "#m", "envelope": build_envelope(&c.from.email, c) } },
                "onSuccessUpdateEmail": { "#s": {
                    "keywords/$draft": null,
                    format!("mailboxIds/{drafts}"): null,
                    format!("mailboxIds/{sent}"): true,
                } },
            }),
            "send-s",
        ),
    ]
}

pub fn keyword_patch(keyword: &str, on: bool) -> (String, Value) {
    (format!("keywords/{keyword}"), if on { json!(true) } else { Value::Null })
}

pub fn email_set_update(account: &str, id: &str, patches: &HashMap<String, serde_json::Map<String, Value>>) -> Value {
    let upd: serde_json::Map<String, Value> = patches.iter().map(|(k, v)| (k.clone(), Value::Object(v.clone()))).collect();
    call("Email/set", json!({ "accountId": account, "update": upd }), id)
}

pub fn email_destroy(account: &str, id: &str, ids: &[String]) -> Value {
    call("Email/set", json!({ "accountId": account, "destroy": ids }), id)
}

/// Pick the sender identity: the one matching the account address, else the first.
pub fn pick_identity(v: &Value, email: &str) -> Option<(String, Option<String>, String)> {
    let list = v.get("list")?.as_array()?;
    let get = |i: &Value| {
        Some((i.get("id")?.as_str()?.to_string(), i.get("name").and_then(Value::as_str).map(str::to_string), i.get("email")?.as_str()?.to_string()))
    };
    list.iter().filter_map(get).find(|(_, _, e)| e.eq_ignore_ascii_case(email)).or_else(|| list.iter().find_map(get))
}

/// First `notCreated`/`notUpdated`/`notDestroyed` entry of a set result for `key` as a user message.
pub fn set_failure(v: &Value, field: &str, key: &str) -> Option<String> {
    v.get(field)?.get(key).map(super::api::set_error_message)
}

/// Incremental SSE parser: feed byte chunks, get `(event, data)` pairs.
#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
    event: String,
    data: Vec<String>,
}

impl SseParser {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<(String, String)> {
        self.buf.extend_from_slice(chunk);
        if self.buf.len() > 1 << 20 {
            self.buf.clear(); // a runaway line: drop it rather than grow without bound
        }
        let mut out = Vec::new();
        while let Some(pos) = self.buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                if !self.data.is_empty() || !self.event.is_empty() {
                    let ev = if self.event.is_empty() { "message".to_string() } else { std::mem::take(&mut self.event) };
                    out.push((ev, self.data.join("\n")));
                }
                self.event.clear();
                self.data.clear();
            } else if line.starts_with(':') {
                // comment / heartbeat
            } else if let Some(v) = line.strip_prefix("event:") {
                self.event = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("data:") {
                self.data.push(v.strip_prefix(' ').unwrap_or(v).to_string());
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folders() -> HashMap<String, i64> {
        [("mb-inbox".to_string(), 1), ("mb-trash".to_string(), 3), ("mb-sent".to_string(), 2)].into_iter().collect()
    }

    const EMAIL: &str = r#"{"id":"e1","threadId":"t1","mailboxIds":{"mb-inbox":true},"keywords":{"$flagged":true},
      "from":[{"name":"Ann","email":"ann@example.com"}],"to":[{"name":null,"email":"me@unlistd.xyz"}],"cc":[],"bcc":null,
      "subject":" Hello ","receivedAt":"2026-12-01T10:00:00Z","preview":"hi  there","hasAttachment":true,"size":123,
      "messageId":["m1@example.com"],"inReplyTo":null,"references":["r0@example.com","r1@example.com"]}"#;

    #[test]
    fn email_maps_to_a_message_row() {
        let e: JEmail = serde_json::from_str(EMAIL).unwrap();
        let m = to_message(&e, "acc", "jacc", &folders()).unwrap();
        assert_eq!((m.folder_id, m.remote_id.as_str(), m.thread_id.as_str()), (1, "e1", "jmap:jacc:t1"));
        assert!(m.unread && m.starred && m.has_att, "no $seen keyword = unread; $flagged = starred");
        assert_eq!(m.subject, "Hello");
        assert_eq!(m.snippet, "hi there");
        assert_eq!(m.date, 1_796_119_200);
        assert_eq!(m.from[0].name.as_deref(), Some("Ann"));
        assert_eq!(m.to[0].name, None);
        assert_eq!(m.message_id_hdr.as_deref(), Some("m1@example.com"));
        assert_eq!(m.refs.len(), 2);
    }

    #[test]
    fn unknown_mailbox_is_skipped_and_lowest_folder_wins() {
        let mut e: JEmail = serde_json::from_str(EMAIL).unwrap();
        e.mailbox_ids = [("zzz".to_string(), true)].into_iter().collect();
        assert!(to_message(&e, "a", "j", &folders()).is_none());
        e.mailbox_ids = [("mb-trash".to_string(), true), ("mb-sent".to_string(), true), ("mb-inbox".to_string(), false)].into_iter().collect();
        assert_eq!(pick_folder(&e, &folders()), Some(2));
    }

    #[test]
    fn mailbox_paths_and_roles() {
        let boxes = vec![
            JMailbox { id: "a".into(), name: "Inbox".into(), parent_id: None, role: Some("inbox".into()) },
            JMailbox { id: "b".into(), name: "Work".into(), parent_id: None, role: None },
            JMailbox { id: "c".into(), name: "Clients".into(), parent_id: Some("b".into()), role: None },
            JMailbox { id: "d".into(), name: "Spam".into(), parent_id: None, role: Some("junk".into()) },
            JMailbox { id: "e".into(), name: "Important".into(), parent_id: None, role: Some("important".into()) },
        ];
        let p = mailbox_paths(&boxes);
        assert_eq!(p[0].3, Some(Role::Inbox));
        assert_eq!(p[2].1, "Work/Clients");
        assert_eq!(p[3].3, Some(Role::Junk));
        assert_eq!(p[4].3, None);
    }

    #[test]
    fn detail_bodies_and_attachments() {
        let v: Value = serde_json::from_str(
            r#"{"list":[{"id":"e1","threadId":"t","mailboxIds":{"x":true},
            "textBody":[{"partId":"1","type":"text/plain"}],"htmlBody":[{"partId":"2","type":"text/html"}],
            "bodyValues":{"1":{"value":"plain"},"2":{"value":"<p>html</p>"}},
            "attachments":[{"partId":"3","blobId":"b1","type":"Image/PNG","name":null,"disposition":"inline","cid":"<LOGO>","size":10},
                           {"partId":"4","blobId":"b2","type":"application/pdf","name":"a.pdf","disposition":"attachment","cid":null,"size":20},
                           {"partId":"5","blobId":null,"type":"x/y"}]}]}"#,
        )
        .unwrap();
        let d = parse_detail(&parse_emails(&v)[0]);
        assert_eq!(d.text.as_deref(), Some("plain"));
        assert_eq!(d.html.as_deref(), Some("<p>html</p>"));
        assert_eq!(d.attachments.len(), 2);
        assert!(d.attachments[0].inline);
        assert_eq!(d.attachments[0].content_id.as_deref(), Some("logo"));
        assert_eq!(d.attachments[0].media_type, "image/png");
        assert_eq!(d.attachments[0].filename, "attachment-1");
        assert!(!d.attachments[1].inline);
        assert_eq!(d.attachments[1].filename, "a.pdf");
    }

    #[test]
    fn html_only_message_has_no_text() {
        let v: Value = serde_json::from_str(
            r#"{"list":[{"id":"e","textBody":[{"partId":"1","type":"text/html"}],"htmlBody":[{"partId":"1","type":"text/html"}],"bodyValues":{"1":{"value":"<b>x</b>"}}}]}"#,
        )
        .unwrap();
        let d = parse_detail(&parse_emails(&v)[0]);
        assert!(d.text.is_none(), "an html part is never presented as plain text");
        assert_eq!(d.html.as_deref(), Some("<b>x</b>"));
    }

    #[test]
    fn msg_id_rules_match_the_gateway() {
        assert!(is_valid_msg_id("abc@example.com"));
        for bad in ["a@b@c", "nobody", "<a@b>", "a b@c", "@b", "a@", "é@x.org"] {
            assert!(!is_valid_msg_id(bad), "{bad}");
        }
        assert!(!is_valid_msg_id(&format!("{}@x", "a".repeat(250))));
        assert_eq!(filter_msg_ids(vec!["<a@b.c>".into(), "bad".into()]), vec!["a@b.c".to_string()]);
    }

    #[test]
    fn control_characters_never_reach_the_gateway() {
        assert_eq!(clean_body_text("a\tb\r\nc\u{7}d\u{7f}e\u{2028}f"), "a\tb\r\ncde\nf");
        assert_eq!(clean_header_text("Re:\r\nBcc: x\u{0}"), "Re:Bcc: x");
        assert_eq!(bare_media_type("Text/HTML; charset=utf-8"), "text/html");
        assert_eq!(bare_media_type("nonsense"), "application/octet-stream");
        assert_eq!(bare_media_type("a/b/c"), "application/octet-stream");
    }

    fn addr(e: &str) -> Address {
        Address { name: None, email: e.into() }
    }

    #[test]
    fn send_request_mirrors_the_web_client() {
        let from = Address { name: Some("Me".into()), email: "me@unlistd.xyz".into() };
        let (to, cc, bcc) = (vec![addr("a@x.org")], vec![addr("A@x.org")], vec![addr("b@y.org")]);
        let atts = vec![("blob1".to_string(), "application/pdf; name=x".to_string(), "x.pdf".to_string())];
        let c = Content {
            from: &from, to: &to, cc: &cc, bcc: &bcc, subject: "Hi", text: "body", html: Some("<p>body</p>"),
            attachments: &atts, in_reply_to: vec!["p@x.org".into()], references: vec!["r@x.org".into(), "bad".into()],
        };
        let calls = send_calls("acc", &c, "ident", "drafts", "sent", "key-1");
        assert_eq!(calls.len(), 2);
        let e = &calls[0][1]["create"]["m"];
        assert_eq!(calls[0][0], "Email/set");
        assert_eq!(calls[0][2], "send-e");
        assert_eq!(e["mailboxIds"], json!({ "drafts": true }));
        assert_eq!(e["keywords"], json!({ "$draft": true, "$seen": true, "$pm-idem-key-1": true }));
        assert!(e.get("bcc").is_none(), "no Bcc header in the sent message");
        assert_eq!(e["textBody"][0]["partId"], "text");
        assert_eq!(e["htmlBody"][0]["type"], "text/html");
        assert_eq!(e["references"], json!(["r@x.org"]));
        assert_eq!(e["inReplyTo"], json!(["p@x.org"]));
        assert_eq!(e["attachments"][0], json!({ "blobId": "blob1", "type": "application/pdf", "name": "x.pdf", "disposition": "attachment" }));
        let s = &calls[1][1];
        assert_eq!(calls[1][0], "EmailSubmission/set");
        assert_eq!(s["create"]["s"]["emailId"], "#m");
        assert_eq!(s["create"]["s"]["identityId"], "ident");
        let rcpt = s["create"]["s"]["envelope"]["rcptTo"].as_array().unwrap();
        assert_eq!(rcpt.len(), 2, "A@x.org duplicates a@x.org");
        assert_eq!(s["create"]["s"]["envelope"]["mailFrom"]["email"], "me@unlistd.xyz");
        assert_eq!(s["onSuccessUpdateEmail"]["#s"]["mailboxIds/sent"], true);
        assert!(s["onSuccessUpdateEmail"]["#s"]["mailboxIds/drafts"].is_null());
        assert!(s["onSuccessUpdateEmail"]["#s"]["keywords/$draft"].is_null());
        assert_eq!(distinct_recipients(&c), 2);
    }

    #[test]
    fn draft_save_keeps_bcc_and_replaces_the_previous_revision() {
        let from = addr("me@unlistd.xyz");
        let bcc = vec![addr("b@y.org")];
        let c = Content { from: &from, to: &[], cc: &[], bcc: &bcc, subject: "", text: "", html: None, attachments: &[], in_reply_to: vec![], references: vec![] };
        let call = save_draft_call("acc", "save", &c, "drafts", Some("old"));
        assert_eq!(call[1]["destroy"], json!(["old"]));
        let d = &call[1]["create"]["d"];
        assert_eq!(d["keywords"], json!({ "$draft": true, "$seen": true }));
        assert_eq!(d["bcc"][0]["email"], "b@y.org");
        assert!(d.get("htmlBody").is_none());
        assert!(save_draft_call("acc", "save", &c, "drafts", None)[1].get("destroy").is_none());
    }

    #[test]
    fn query_uses_a_back_reference_and_bounded_limit() {
        let q = query_and_get("acc", "p0", 400, 9999);
        assert_eq!(q[0][1]["limit"], 200);
        assert_eq!(q[0][1]["position"], 400);
        assert_eq!(q[1][1]["#ids"]["resultOf"], "p0-q");
        assert!(q[1][1].get("ids").is_none());
    }

    #[test]
    fn identity_prefers_the_account_address() {
        let v = json!({"list":[{"id":"1","name":"Alias","email":"alias@unlistd.xyz"},{"id":"2","name":"Me","email":"Me@unlistd.xyz"}]});
        assert_eq!(pick_identity(&v, "me@unlistd.xyz").unwrap().0, "2");
        assert_eq!(pick_identity(&v, "zzz@unlistd.xyz").unwrap().0, "1");
        assert!(pick_identity(&json!({"list":[]}), "a@b.c").is_none());
    }

    #[test]
    fn sse_events_are_parsed_across_chunks() {
        let mut p = SseParser::default();
        assert!(p.push(b": connected\n\nevent: sta").is_empty());
        let ev = p.push(b"te\ndata: {\"a\":1}\n\n: ping\n\nevent: closed\r\ndata: {}\r\n\r\n");
        assert_eq!(ev, vec![("state".to_string(), "{\"a\":1}".to_string()), ("closed".to_string(), "{}".to_string())]);
    }

    #[test]
    fn sync_state_round_trips() {
        let s = SyncState { email_state: Some("e5".into()), mailbox_state: None, jmap_account: Some("j".into()), identity_id: None };
        assert_eq!(SyncState::parse(Some(&s.to_json())), s);
        assert_eq!(SyncState::parse(Some("garbage")), SyncState::default());
        assert_eq!(SyncState::parse(None), SyncState::default());
    }
}
