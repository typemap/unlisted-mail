//! End-to-end tests of unlisted accounts against an in-process fake of the unlisted API
//! (`/auth/login` with the TOTP step, `/jmap/session`, `/jmap`, upload/download, `/jmap/events`).
//! The fake enforces the gateway rules that matter to the client: CSRF headers, session cookie, call and
//! query-limit caps, JMAP-form msg-ids, no `header:*` properties, send limits as `{error:{code,message}}`.

#![allow(clippy::type_complexity, clippy::cloned_ref_to_slice_refs, clippy::collapsible_match, clippy::needless_borrows_for_generic_args)]

use crate::error::ErrorCode;
use crate::events::EventSink;
use crate::secrets::{account_key, MemoryStore, SecretStore};
use crate::service::Mail;
use crate::store::Store;
use crate::types::*;
use crate::unlisted::api::ApiConfig;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::response::Response;
use axum::Router;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const ORIGIN: &str = "http://localhost:5173";
const PASSWORD: &str = "correct horse battery staple";
const TOTP: &str = "123456";
const ACC: &str = "11111111-2222-3333-4444-555555555555";

#[derive(Clone, Default)]
struct Email {
    id: String,
    thread: String,
    mailboxes: Vec<String>,
    keywords: BTreeSet<String>,
    subject: String,
    from: (Option<String>, String),
    to: Vec<String>,
    bcc: Vec<String>,
    received: i64,
    text: String,
    html: Option<String>,
    atts: Vec<(String, String, String, Option<String>)>, // (blob, name, type, cid)
    message_id: String,
    in_reply_to: Option<String>,
    references: Vec<String>,
}

#[derive(Default)]
struct State_ {
    version: u64,
    log: Vec<(u64, String, bool)>,
    emails: Vec<Email>,
    blobs: HashMap<String, Vec<u8>>,
    sessions: HashSet<String>,
    submissions: Vec<Value>,
    logins: u32,
    logouts: u32,
    next: u32,
    problems: Vec<String>,
    sse_connections: u32,
    password_seen_in_cookie: bool,
}

struct Mock {
    st: Mutex<State_>,
    push: tokio::sync::broadcast::Sender<()>,
}

fn mailboxes() -> Value {
    json!([
        {"id":"mb-in","name":"Inbox","parentId":null,"role":"inbox","sortOrder":1},
        {"id":"mb-sent","name":"Sent","parentId":null,"role":"sent","sortOrder":2},
        {"id":"mb-drafts","name":"Drafts","parentId":null,"role":"drafts","sortOrder":3},
        {"id":"mb-trash","name":"Trash","parentId":null,"role":"trash","sortOrder":4},
        {"id":"mb-work","name":"Work","parentId":null,"role":null,"sortOrder":5}
    ])
}

fn rfc3339(ts: i64) -> String {
    chrono::DateTime::from_timestamp(ts, 0).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn email_json(e: &Email) -> Value {
    let addr = |l: &[String]| json!(l.iter().map(|a| json!({"name": null, "email": a})).collect::<Vec<_>>());
    let part = |i: usize, (blob, name, ty, cid): &(String, String, String, Option<String>)| {
        json!({"partId": format!("a{i}"), "blobId": blob, "size": 5, "type": ty, "name": name,
               "disposition": if cid.is_some() { "inline" } else { "attachment" }, "cid": cid})
    };
    let mut bv = json!({"t": {"value": e.text}});
    let mut html_body = json!([]);
    if let Some(h) = &e.html {
        bv["h"] = json!({"value": h});
        html_body = json!([{"partId":"h","type":"text/html"}]);
    }
    json!({
        "id": e.id, "threadId": e.thread,
        "mailboxIds": e.mailboxes.iter().map(|m| (m.clone(), json!(true))).collect::<serde_json::Map<_, _>>(),
        "keywords": e.keywords.iter().map(|k| (k.clone(), json!(true))).collect::<serde_json::Map<_, _>>(),
        "from": [{"name": e.from.0, "email": e.from.1}], "to": addr(&e.to), "cc": [], "bcc": if e.bcc.is_empty() { Value::Null } else { addr(&e.bcc) },
        "replyTo": null, "subject": e.subject, "receivedAt": rfc3339(e.received), "sentAt": rfc3339(e.received),
        "preview": e.text.chars().take(50).collect::<String>(), "hasAttachment": e.atts.iter().any(|a| a.3.is_none()), "size": 1000,
        "messageId": [e.message_id], "inReplyTo": e.in_reply_to.as_ref().map(|i| json!([i])).unwrap_or(Value::Null),
        "references": if e.references.is_empty() { Value::Null } else { json!(e.references) },
        "attachments": e.atts.iter().enumerate().map(|(i, a)| part(i, a)).collect::<Vec<_>>(),
        "textBody": [{"partId":"t","type":"text/plain"}], "htmlBody": html_body, "bodyValues": bv,
    })
}

impl State_ {
    fn bump(&mut self, id: &str, destroyed: bool) {
        self.version += 1;
        self.log.push((self.version, id.to_string(), destroyed));
    }
    fn add(&mut self, mut e: Email) -> String {
        self.next += 1;
        if e.id.is_empty() {
            e.id = format!("e{}", self.next);
        }
        if e.thread.is_empty() {
            e.thread = format!("t{}", e.id);
        }
        if e.message_id.is_empty() {
            e.message_id = format!("{}@mock.test", e.id);
        }
        let id = e.id.clone();
        self.emails.push(e);
        self.bump(&id, false);
        id
    }
}

fn problem(status: StatusCode, code: &str, message: &str) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"error": {"code": code, "message": message}}).to_string()))
        .unwrap()
}

fn json_ok(v: Value) -> Response {
    Response::builder().status(200).header(header::CONTENT_TYPE, "application/json").body(Body::from(v.to_string())).unwrap()
}

fn cookie_of(h: &HeaderMap) -> Option<String> {
    let c = h.get(header::COOKIE)?.to_str().ok()?;
    c.split(';').filter_map(|p| p.trim().strip_prefix("__Host-pm_session=")).next().map(str::to_string)
}

fn bad(m: &Mock, what: impl Into<String>) {
    m.st.lock().unwrap().problems.push(what.into());
}

fn gateway_check_set(obj: &Value, m: &Mock) -> Result<(), Response> {
    fn walk(v: &Value, out: &mut Vec<String>) {
        match v {
            Value::Object(o) => {
                for (k, v) in o {
                    if k.starts_with("header:") || k == "headers" {
                        out.push(format!("forbidden property {k}"));
                    }
                    walk(v, out);
                }
            }
            Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
            Value::String(s) => {
                if s.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n')) {
                    out.push("control character".into());
                }
            }
            _ => {}
        }
    }
    let mut p = vec![];
    walk(obj, &mut p);
    for k in ["messageId", "references", "inReplyTo"] {
        for id in obj.get(k).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if id.contains(['<', '>', ' ']) || id.matches('@').count() != 1 {
                p.push(format!("bad msg-id {id}"));
            }
        }
    }
    if p.is_empty() {
        Ok(())
    } else {
        bad(m, p.join(","));
        Err(problem(StatusCode::BAD_REQUEST, "invalid_arguments", "refused by the gateway"))
    }
}

fn resolve_ids(args: &Value, results: &HashMap<String, Value>) -> Vec<String> {
    if let Some(r) = args.get("#ids") {
        let from = r.get("resultOf").and_then(Value::as_str).unwrap_or("");
        return results
            .get(from)
            .and_then(|v| v.get("ids"))
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
    }
    args.get("ids").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn apply_patch(e: &mut Email, patch: &serde_json::Map<String, Value>) {
    for (k, v) in patch {
        if let Some(kw) = k.strip_prefix("keywords/") {
            if v.is_null() {
                e.keywords.remove(kw);
            } else {
                e.keywords.insert(kw.to_string());
            }
        } else if let Some(mb) = k.strip_prefix("mailboxIds/") {
            e.mailboxes.retain(|m| m != mb);
            if v == &json!(true) {
                e.mailboxes.push(mb.to_string());
            }
        } else if k == "mailboxIds" {
            e.mailboxes = v.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
        }
    }
}

fn jmap(m: &Mock, body: &Value) -> Response {
    let calls = body.get("methodCalls").and_then(Value::as_array).cloned().unwrap_or_default();
    if calls.len() > 16 {
        return problem(StatusCode::BAD_REQUEST, "too_many_calls", "too many calls");
    }
    let mut out = Vec::new();
    let mut results: HashMap<String, Value> = HashMap::new();
    let mut created: HashMap<String, String> = HashMap::new();
    for c in &calls {
        let (name, args, id) = (c[0].as_str().unwrap_or(""), &c[1], c[2].as_str().unwrap_or("").to_string());
        if name == "Email/import" {
            return problem(StatusCode::BAD_REQUEST, "method_not_allowed", "Email/import is not allowed");
        }
        if args["accountId"] != ACC {
            out.push(json!(["error", {"type": "accountNotFound"}, id]));
            continue;
        }
        let mut st = m.st.lock().unwrap();
        let res: Value = match name {
            "Mailbox/get" => json!({"accountId": ACC, "state": "mb1", "list": mailboxes(), "notFound": []}),
            "Mailbox/changes" => json!({"accountId": ACC, "oldState": "mb1", "newState": "mb1", "hasMoreChanges": false, "created": [], "updated": [], "destroyed": []}),
            "Identity/get" => json!({"accountId": ACC, "state": "i1", "list": [{"id":"ident1","name":"Alice","email":"alice@unlistd.xyz"}], "notFound": []}),
            "Email/query" => {
                let limit = args["limit"].as_u64();
                if limit.is_none() || limit > Some(200) {
                    drop(st);
                    return problem(StatusCode::BAD_REQUEST, "invalid_arguments", "limit required, at most 200");
                }
                let mut v: Vec<&Email> = st.emails.iter().collect();
                v.sort_by(|a, b| b.received.cmp(&a.received).then(b.id.cmp(&a.id)));
                let pos = args["position"].as_u64().unwrap_or(0) as usize;
                let ids: Vec<&str> = v.iter().skip(pos).take(limit.unwrap() as usize).map(|e| e.id.as_str()).collect();
                json!({"accountId": ACC, "queryState": format!("q{}", st.version), "canCalculateChanges": true, "position": pos, "ids": ids, "total": v.len()})
            }
            "Email/get" => {
                let ids = resolve_ids(args, &results);
                let list: Vec<Value> = ids.iter().filter_map(|i| st.emails.iter().find(|e| &e.id == i)).map(email_json).collect();
                let nf: Vec<&String> = ids.iter().filter(|i| !st.emails.iter().any(|e| &e.id == *i)).collect();
                json!({"accountId": ACC, "state": format!("s{}", st.version), "list": list, "notFound": nf})
            }
            "Email/changes" => {
                let since: u64 = args["sinceState"].as_str().and_then(|s| s.strip_prefix('s')).and_then(|s| s.parse().ok()).unwrap_or(0);
                let mut updated = BTreeSet::new();
                let mut destroyed = BTreeSet::new();
                for (v, id, d) in &st.log {
                    if *v > since {
                        if *d {
                            updated.remove(id);
                            destroyed.insert(id.clone());
                        } else if st.emails.iter().any(|e| &e.id == id) {
                            updated.insert(id.clone());
                        }
                    }
                }
                json!({"accountId": ACC, "oldState": args["sinceState"], "newState": format!("s{}", st.version), "hasMoreChanges": false,
                       "created": [], "updated": updated, "destroyed": destroyed})
            }
            "Thread/get" => {
                let t = args["ids"][0].as_str().unwrap_or("");
                let ids: Vec<&str> = st.emails.iter().filter(|e| e.thread == t).map(|e| e.id.as_str()).collect();
                json!({"accountId": ACC, "state": "th", "list": [{"id": t, "emailIds": ids}], "notFound": []})
            }
            "Email/set" => {
                let old = format!("s{}", st.version);
                let mut r = json!({"accountId": ACC, "oldState": old});
                let mut cmap = serde_json::Map::new();
                for (key, obj) in args.get("create").and_then(Value::as_object).into_iter().flatten() {
                    if let Err(resp) = gateway_check_set(obj, m) {
                        return resp;
                    }
                    let subject = obj["subject"].as_str().unwrap_or("").to_string();
                    let addrs = |k: &str| -> Vec<String> {
                        obj.get(k).and_then(Value::as_array).into_iter().flatten().filter_map(|a| a["email"].as_str().map(str::to_string)).collect()
                    };
                    let mut atts = vec![];
                    for a in obj.get("attachments").and_then(Value::as_array).into_iter().flatten() {
                        let blob = a["blobId"].as_str().unwrap_or("").to_string();
                        if !st.blobs.contains_key(&blob) {
                            drop(st);
                            return problem(StatusCode::BAD_REQUEST, "invalid_arguments", "unknown blob");
                        }
                        atts.push((blob, a["name"].as_str().unwrap_or("").to_string(), a["type"].as_str().unwrap_or("").to_string(), None));
                    }
                    let e = Email {
                        mailboxes: obj["mailboxIds"].as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default(),
                        keywords: obj["keywords"].as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default(),
                        subject,
                        from: (None, addrs("from").first().cloned().unwrap_or_default()),
                        to: addrs("to"),
                        bcc: addrs("bcc"),
                        received: 1_800_000_000 + st.next as i64,
                        text: obj["bodyValues"]["text"]["value"].as_str().unwrap_or("").to_string(),
                        html: obj["bodyValues"]["html"]["value"].as_str().map(str::to_string),
                        atts,
                        in_reply_to: obj["inReplyTo"][0].as_str().map(str::to_string),
                        references: obj.get("references").and_then(Value::as_array).into_iter().flatten().filter_map(|x| x.as_str().map(str::to_string)).collect(),
                        ..Default::default()
                    };
                    let new_id = st.add(e);
                    created.insert(key.clone(), new_id.clone());
                    cmap.insert(key.clone(), json!({"id": new_id}));
                }
                if !cmap.is_empty() {
                    r["created"] = Value::Object(cmap);
                }
                let mut upd = serde_json::Map::new();
                for (eid, patch) in args.get("update").and_then(Value::as_object).into_iter().flatten() {
                    if let Some(i) = st.emails.iter().position(|e| &e.id == eid) {
                        let mut e = st.emails[i].clone();
                        apply_patch(&mut e, patch.as_object().unwrap());
                        st.emails[i] = e;
                        st.bump(eid, false);
                        upd.insert(eid.clone(), Value::Null);
                    }
                }
                if !upd.is_empty() {
                    r["updated"] = Value::Object(upd);
                }
                let mut gone = vec![];
                for eid in args.get("destroy").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    if st.emails.iter().any(|e| e.id == eid) {
                        st.emails.retain(|e| e.id != eid);
                        st.bump(eid, true);
                        gone.push(eid.to_string());
                    }
                }
                if !gone.is_empty() {
                    r["destroyed"] = json!(gone);
                }
                r["newState"] = json!(format!("s{}", st.version));
                r
            }
            "EmailSubmission/set" => {
                let s = &args["create"]["s"];
                let eid = s["emailId"].as_str().and_then(|r| r.strip_prefix('#')).and_then(|k| created.get(k).cloned()).unwrap_or_default();
                if st.emails.iter().find(|e| e.id == eid).is_some_and(|e| e.subject.contains("LIMIT")) {
                    drop(st);
                    let mut r = problem(StatusCode::TOO_MANY_REQUESTS, "send_budget_exceeded", "Daily sending limit reached for this mailbox.");
                    r.headers_mut().insert("Retry-After", "3600".parse().unwrap());
                    return r;
                }
                st.submissions.push(json!({"identityId": s["identityId"], "emailId": eid, "envelope": s["envelope"]}));
                if let Some(p) = args["onSuccessUpdateEmail"]["#s"].as_object() {
                    if let Some(i) = st.emails.iter().position(|e| e.id == eid) {
                        let mut e = st.emails[i].clone();
                        apply_patch(&mut e, p);
                        st.emails[i] = e;
                        st.bump(&eid, false);
                    }
                }
                json!({"accountId": ACC, "oldState": "x", "newState": "y", "created": {"s": {"id": "sub1"}}})
            }
            other => json!({"__unsupported": other}),
        };
        if res.get("__unsupported").is_some() {
            out.push(json!(["error", {"type": "unknownMethod"}, id]));
        } else {
            results.insert(id.clone(), res.clone());
            out.push(json!([name, res, id]));
            // Like the real server (RFC 8621 7.5): onSuccessUpdateEmail adds an implicit Email/set with the same call id.
            if name == "EmailSubmission/set" && args.get("onSuccessUpdateEmail").is_some() {
                out.push(json!(["Email/set", {"accountId": ACC, "oldState": "x", "newState": "y", "updated": {}}, id]));
            }
        }
    }
    json_ok(json!({"methodResponses": out, "sessionState": "ss"}))
}

async fn handle(State(m): State<Arc<Mock>>, req: Request<Body>) -> Response {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path().to_string();
    let Some(path) = path.strip_prefix("/api/v1") else { return problem(StatusCode::NOT_FOUND, "not_found", "no such route") };
    let path = path.to_string();
    let bytes = axum::body::to_bytes(body, 40 << 20).await.unwrap_or_default();
    let unsafe_method = parts.method != Method::GET;
    if unsafe_method {
        let origin_ok = parts.headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) == Some(ORIGIN);
        let csrf_ok = parts.headers.get("x-requested-with").and_then(|v| v.to_str().ok()) == Some("private-mail");
        if !origin_ok {
            return problem(StatusCode::FORBIDDEN, "csrf_origin", "Request origin not allowed");
        }
        if !csrf_ok {
            return problem(StatusCode::FORBIDDEN, "csrf_header", "Missing required request header");
        }
    }
    if parts.headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).is_none_or(|u| !u.starts_with("unlisted-mail-desktop/")) {
        bad(&m, "missing user agent");
    }
    if path == "/auth/login" {
        let b: Value = serde_json::from_slice(&bytes).unwrap_or_default();
        let login = b["login"].as_str().unwrap_or("");
        if login == "limited@unlistd.xyz" {
            let mut r = problem(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many attempts. Try again later.");
            r.headers_mut().insert("Retry-After", "42".parse().unwrap());
            return r;
        }
        if login != "alice@unlistd.xyz" || b["password"] != PASSWORD {
            return problem(StatusCode::UNAUTHORIZED, "invalid_credentials", "Invalid credentials");
        }
        let second = b.get("totp").or_else(|| b.get("recoveryCode"));
        match second.and_then(Value::as_str) {
            None => return problem(StatusCode::UNAUTHORIZED, "second_factor_required", "Second factor required"),
            Some(c) if c == TOTP || c == "abcd-efgh" => {}
            Some(_) => return problem(StatusCode::UNAUTHORIZED, "invalid_credentials", "Invalid credentials"),
        }
        let mut st = m.st.lock().unwrap();
        st.logins += 1;
        let token = format!("tok{}x", st.logins);
        st.sessions.insert(token.clone());
        let mut r = json_ok(json!({"user": {"id": "u1", "login": login, "role": "user"}}));
        r.headers_mut().insert(header::SET_COOKIE, format!("__Host-pm_session={token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=3600").parse().unwrap());
        return r;
    }
    let token = cookie_of(&parts.headers);
    let authed = token.as_ref().is_some_and(|t| m.st.lock().unwrap().sessions.contains(t));
    if !authed {
        return problem(StatusCode::UNAUTHORIZED, "unauthenticated", "Sign in");
    }
    if token.as_deref().is_some_and(|t| t.contains(PASSWORD)) {
        m.st.lock().unwrap().password_seen_in_cookie = true;
    }
    match (parts.method.clone(), path.as_str()) {
        (Method::POST, "/auth/logout") => {
            let mut st = m.st.lock().unwrap();
            st.logouts += 1;
            st.sessions.remove(token.as_deref().unwrap());
            Response::builder().status(204).body(Body::empty()).unwrap()
        }
        (Method::GET, "/jmap/session") => json_ok(json!({
            "accounts": {ACC: {"name": "alice@unlistd.xyz", "isPersonal": true}},
            "primaryAccounts": {"urn:ietf:params:jmap:mail": ACC},
            "capabilities": {}, "username": "alice@unlistd.xyz", "state": "s",
        })),
        (Method::POST, "/jmap") => {
            if !parts.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|c| c.starts_with("application/json")) {
                return problem(StatusCode::UNSUPPORTED_MEDIA_TYPE, "not_json", "Content-Type must be application/json");
            }
            match serde_json::from_slice::<Value>(&bytes) {
                Ok(b) => jmap(&m, &b),
                Err(_) => problem(StatusCode::BAD_REQUEST, "not_json", "bad json"),
            }
        }
        (Method::POST, p) if p.starts_with(&format!("/jmap/upload/{ACC}")) => {
            if bytes.is_empty() {
                return problem(StatusCode::BAD_REQUEST, "invalid_request", "Empty upload");
            }
            let mut st = m.st.lock().unwrap();
            st.next += 1;
            let blob = format!("blob{}", st.next);
            st.blobs.insert(blob.clone(), bytes.to_vec());
            let mut r = json_ok(json!({"blobId": blob, "type": "application/octet-stream", "size": bytes.len()}));
            *r.status_mut() = StatusCode::CREATED;
            r
        }
        (Method::GET, p) if p.starts_with(&format!("/jmap/download/{ACC}/")) => {
            let blob = p.split('/').nth(4).unwrap_or("");
            match m.st.lock().unwrap().blobs.get(blob) {
                Some(d) => Response::builder()
                    .header(header::CONTENT_TYPE, "application/octet-stream")
                    .body(Body::from(d.clone()))
                    .unwrap(),
                None => problem(StatusCode::NOT_FOUND, "not_found", "no such blob"),
            }
        }
        (Method::GET, "/jmap/events") => {
            m.st.lock().unwrap().sse_connections += 1;
            let rx = m.push.subscribe();
            let stream = futures::stream::unfold((rx, true), |(mut rx, first)| async move {
                if first {
                    return Some((Ok::<Bytes, std::convert::Infallible>(Bytes::from_static(b": connected\n\n")), (rx, false)));
                }
                match rx.recv().await {
                    Ok(()) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            let ev = format!("event: state\ndata: {}\n\n", json!({"@type": "StateChange", "changed": {ACC: {"Email": "x"}}}));
                        Some((Ok(Bytes::from(ev)), (rx, false)))
                    }
                    Err(_) => None,
                }
            });
            Response::builder().header(header::CONTENT_TYPE, "text/event-stream").body(Body::from_stream(stream)).unwrap()
        }
        _ => problem(StatusCode::NOT_FOUND, "not_found", "no such route"),
    }
}

struct Fake {
    mock: Arc<Mock>,
    cfg: ApiConfig,
}

async fn start_fake() -> Fake {
    let (tx, _) = tokio::sync::broadcast::channel(16);
    let mock = Arc::new(Mock { st: Mutex::new(State_::default()), push: tx });
    {
        let mut st = mock.st.lock().unwrap();
        let mk = |subject: &str, text: &str, ts: i64| Email {
            mailboxes: vec!["mb-in".into()],
            subject: subject.into(),
            from: (Some("Ann".into()), "ann@example.com".into()),
            to: vec!["alice@unlistd.xyz".into()],
            received: ts,
            text: text.into(),
            ..Default::default()
        };
        st.add(Email { html: Some(r#"<p>Hello <b>world</b></p><img src="https://tracker.example/x.png"><a href="https://example.org/a">link</a><script>alert(1)</script>"#.into()), ..mk("Welcome", "Hello world unique-token-zebra", 1_700_000_300) });
        st.add(Email { thread: "thr-1".into(), ..mk("Plan", "first", 1_700_000_200) });
        st.add(Email { thread: "thr-1".into(), keywords: ["$seen".to_string()].into_iter().collect(), ..mk("Re: Plan", "second", 1_700_000_250) });
        let blob = "blob-seed".to_string();
        st.blobs.insert(blob.clone(), b"PDFDATA".to_vec());
        st.add(Email { atts: vec![(blob, "report.pdf".into(), "application/pdf".into(), None)], ..mk("With attachment", "see attached", 1_700_000_100) });
    }
    let app = Router::new().fallback(handle).with_state(mock.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    Fake { mock, cfg: ApiConfig::custom(&format!("http://127.0.0.1:{port}/api/v1"), ORIGIN).unwrap() }
}

async fn wait_until<F: FnMut() -> bool>(what: &str, secs: u64, mut f: F) {
    let end = tokio::time::Instant::now() + Duration::from_secs(secs);
    while tokio::time::Instant::now() < end {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("timed out waiting for: {what}");
}

struct H {
    mail: Arc<Mail>,
    events: Arc<Mutex<Vec<AppEvent>>>,
    secrets: Arc<MemoryStore>,
    fake: Fake,
    account: Account,
}

impl H {
    fn list(&self, role: UnifiedRole) -> Vec<MessageSummary> {
        self.mail.list_messages(&MailboxRef::Unified { role }, None, 100).unwrap().items
    }
    fn status(&self) -> AccountStatus {
        self.mail.list_accounts().unwrap()[0].status
    }
    fn emails(&self) -> Vec<Email> {
        self.fake.mock.st.lock().unwrap().emails.clone()
    }
}

fn new_mail(fake: &Fake) -> (Arc<Mail>, Arc<Mutex<Vec<AppEvent>>>, Arc<MemoryStore>) {
    let events: Arc<Mutex<Vec<AppEvent>>> = Arc::new(Mutex::new(vec![]));
    let ev = events.clone();
    let sink: EventSink = Arc::new(move |e| ev.lock().unwrap().push(e));
    let secrets = Arc::new(MemoryStore::default());
    let store = Arc::new(Store::open_in_memory([7; 32]).unwrap());
    let tmp = std::env::temp_dir().join(format!("um-unl-{}", uuid::Uuid::new_v4()));
    (Mail::with_api(store, secrets.clone(), sink, tmp, fake.cfg.clone()), events, secrets)
}

async fn harness() -> H {
    let fake = start_fake().await;
    let (mail, events, secrets) = new_mail(&fake);
    let account = mail.add_unlisted_account("alice@unlistd.xyz", PASSWORD, Some(TOTP), Some("Alice")).await.unwrap();
    let m2 = mail.clone();
    wait_until("initial sync", 20, move || {
        m2.list_folders(None).unwrap().iter().any(|f| f.role == Some(Role::Trash))
            && m2.list_accounts().unwrap()[0].status == AccountStatus::Ok
            && m2.list_messages(&MailboxRef::Unified { role: UnifiedRole::Inbox }, None, 50).unwrap().items.len() == 4
    })
    .await;
    H { mail, events, secrets, fake, account }
}

fn addr(e: &str) -> Address {
    Address { name: None, email: e.into() }
}

fn draft(account: &str, to: &str, subject: &str) -> Draft {
    Draft {
        id: None,
        account_id: account.into(),
        to: vec![addr(to)],
        cc: vec![],
        bcc: vec![addr("hidden@example.net")],
        subject: subject.into(),
        html: Some("<p>hi</p>".into()),
        text: "hi".into(),
        in_reply_to: None,
        forward_of: None,
        attachments: vec![],
    }
}

#[tokio::test]
async fn sign_in_flow_and_error_mapping() {
    let fake = start_fake().await;
    let (mail, _, secrets) = new_mail(&fake);
    let e = mail.add_unlisted_account("alice@unlistd.xyz", "nope", None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::AuthFailed);
    let e = mail.add_unlisted_account("alice@unlistd.xyz", PASSWORD, None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::TotpRequired);
    let e = mail.add_unlisted_account("alice@unlistd.xyz", PASSWORD, Some("000000"), None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::TotpInvalid);
    let e = mail.add_unlisted_account("limited@unlistd.xyz", PASSWORD, None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::RateLimited);
    assert_eq!(e.retry_after_seconds, Some(42));
    assert!(e.message.contains("42 seconds"), "{}", e.message);
    let json = serde_json::to_value(&e).unwrap();
    assert_eq!(json["retryAfterSeconds"], 42);
    assert!(serde_json::to_value(&mail.add_unlisted_account("alice@unlistd.xyz", "x", None, None).await.unwrap_err()).unwrap().get("retryAfterSeconds").is_none());
    let e = mail.add_unlisted_account("bob@example.org", PASSWORD, None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidInput);
    assert!(mail.list_accounts().unwrap().is_empty(), "failed sign-ins leave nothing behind");
    // A recovery code works as the second factor.
    let acc = mail.add_unlisted_account("alice@unlistd.xyz", PASSWORD, Some("abcd-efgh"), None).await.unwrap();
    assert_eq!(acc.provider, Provider::Unlisted);
    assert_eq!(acc.display_name, "alice@unlistd.xyz");
    let stored = secrets.get(&account_key(&acc.id)).unwrap().unwrap();
    assert!(stored.starts_with("tok"), "the session cookie is stored");
    assert_ne!(stored, PASSWORD);
    assert!(!fake.mock.st.lock().unwrap().password_seen_in_cookie);
    let dup = mail.add_unlisted_account("alice@unlistd.xyz", PASSWORD, Some(TOTP), None).await.unwrap_err();
    assert_eq!(dup.code, ErrorCode::InvalidInput);
    mail.remove_account(&acc.id).await.unwrap();
    assert!(secrets.get(&account_key(&acc.id)).unwrap().is_none());
    assert_eq!(fake.mock.st.lock().unwrap().logouts, 1, "remove_account ends the server session");
    assert!(fake.mock.st.lock().unwrap().problems.is_empty(), "{:?}", fake.mock.st.lock().unwrap().problems);
}

#[tokio::test]
async fn full_flow_sync_read_flag_move_draft_send_push_and_relogin() {
    let h = harness().await;
    let mail = &h.mail;
    assert_eq!(h.account.provider, Provider::Unlisted);

    // ---- sync: folders with roles, headers newest first, JMAP threads
    let folders = mail.list_folders(Some(&h.account.id)).unwrap();
    for r in [Role::Inbox, Role::Sent, Role::Drafts, Role::Trash] {
        assert!(folders.iter().any(|f| f.role == Some(r)), "{r:?}");
    }
    assert!(folders.iter().any(|f| f.name == "Work" && f.role.is_none()));
    let inbox = h.list(UnifiedRole::Inbox);
    assert_eq!(inbox.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["Welcome", "Re: Plan", "Plan", "With attachment"]);
    assert!(inbox[3].has_attachments);
    assert!(inbox[1].thread_id == inbox[2].thread_id && inbox[1].thread_id.starts_with("jmap:"));
    assert!(!inbox[1].unread && inbox[0].unread, "$seen decides unread");

    // ---- read: body, sanitized html, remote content blocked, link guard attributes
    let welcome = mail.get_message(&inbox[0].id).await.unwrap();
    let html = welcome.html.clone().unwrap();
    assert!(!html.contains("<script") && !html.contains("tracker.example"), "{html}");
    assert_eq!(welcome.remote_content_blocked, 1);
    assert!(html.contains("noopener") && html.contains("_blank"));
    assert!(welcome.text.unwrap().contains("unique-token-zebra"));
    assert_eq!(mail.search("zebra", None, None, 10).unwrap().items.len(), 1, "local FTS sees the fetched body");
    let allowed = mail.load_remote_content(&inbox[0].id).await.unwrap();
    assert!(allowed.remote_content_allowed && allowed.html.unwrap().contains("tracker.example"));

    // ---- thread by JMAP threadId
    let thread = mail.list_thread(&inbox[1].thread_id).await.unwrap();
    assert_eq!(thread.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["Plan", "Re: Plan"]);

    // ---- attachments: download on demand and save
    let att_msg = mail.get_message(&inbox[3].id).await.unwrap();
    assert_eq!(att_msg.attachments.len(), 1);
    assert_eq!(att_msg.attachments[0].filename, "report.pdf");
    let out = std::env::temp_dir().join(format!("um-unl-att-{}.pdf", uuid::Uuid::new_v4()));
    mail.save_attachment(&inbox[3].id, &att_msg.attachments[0].id, out.to_str().unwrap()).await.unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), b"PDFDATA");
    let _ = std::fs::remove_file(out);

    // ---- flags both ways
    mail.set_flags(&[inbox[0].id.clone()], Some(false), Some(true)).unwrap();
    let wid = inbox[0].id.clone();
    let f = h.fake.mock.clone();
    wait_until("flags on the server", 10, move || {
        f.st.lock().unwrap().emails.iter().any(|e| e.subject == "Welcome" && e.keywords.contains("$seen") && e.keywords.contains("$flagged"))
    })
    .await;
    // a server-side change comes back: another client marks "Plan" read
    {
        let mut st = h.fake.mock.st.lock().unwrap();
        let i = st.emails.iter().position(|e| e.subject == "Plan").unwrap();
        st.emails[i].keywords.insert("$seen".into());
        let id = st.emails[i].id.clone();
        st.bump(&id, false);
    }
    h.fake.mock.push.send(()).unwrap();
    let m2 = mail.clone();
    wait_until("server flag arrives", 10, move || {
        m2.list_messages(&MailboxRef::Unified { role: UnifiedRole::Inbox }, None, 50).unwrap().items.iter().any(|m| m.subject == "Plan" && !m.unread)
    })
    .await;
    assert!(h.list(UnifiedRole::Starred).iter().any(|m| m.id == wid));

    // ---- move to Trash, then permanent delete from Trash
    let plan = h.list(UnifiedRole::Inbox).into_iter().find(|m| m.subject == "Plan").unwrap();
    mail.move_messages(&[plan.id.clone()], &MoveTarget::Role { role: Role::Trash }).unwrap();
    assert!(h.list(UnifiedRole::Inbox).iter().all(|m| m.subject != "Plan"), "optimistic local move");
    let f = h.fake.mock.clone();
    wait_until("move on the server", 10, move || {
        f.st.lock().unwrap().emails.iter().any(|e| e.subject == "Plan" && e.mailboxes == vec!["mb-trash".to_string()])
    })
    .await;
    let m2 = mail.clone();
    wait_until("trash lists it", 10, move || m2.list_messages(&MailboxRef::Unified { role: UnifiedRole::Trash }, None, 50).unwrap().items.len() == 1).await;
    let in_trash = h.list(UnifiedRole::Trash);
    mail.delete_messages(&[in_trash[0].id.clone()]).unwrap();
    let f = h.fake.mock.clone();
    wait_until("destroyed on the server", 10, move || f.st.lock().unwrap().emails.iter().all(|e| e.subject != "Plan")).await;
    // delete from the inbox goes to Trash
    let ws = h.list(UnifiedRole::Inbox).into_iter().find(|m| m.subject == "With attachment").unwrap();
    mail.delete_messages(&[ws.id.clone()]).unwrap();
    let f = h.fake.mock.clone();
    wait_until("trashed on the server", 10, move || {
        f.st.lock().unwrap().emails.iter().any(|e| e.subject == "With attachment" && e.mailboxes == vec!["mb-trash".to_string()])
    })
    .await;

    // ---- drafts: create with an attachment, replace, and a single draft remains
    let file = std::env::temp_dir().join(format!("um-unl-up-{}.txt", uuid::Uuid::new_v4()));
    std::fs::write(&file, b"attachment bytes").unwrap();
    let mut d = draft(&h.account.id, "bob@example.org", "Draft one");
    d.attachments = vec![DraftAttachment::Path { path: file.to_string_lossy().to_string() }];
    let id1 = mail.save_draft(&d).await.unwrap();
    assert_eq!(h.list(UnifiedRole::Drafts).len(), 1);
    {
        let st = h.fake.mock.st.lock().unwrap();
        let e = st.emails.iter().find(|e| e.subject == "Draft one").unwrap();
        assert!(e.keywords.contains("$draft") && e.keywords.contains("$seen"));
        assert_eq!(e.mailboxes, vec!["mb-drafts".to_string()]);
        assert_eq!(e.bcc, vec!["hidden@example.net".to_string()], "drafts keep Bcc");
        assert_eq!(st.blobs.get(&e.atts[0].0).unwrap(), b"attachment bytes");
    }
    let mut d2 = draft(&h.account.id, "bob@example.org", "Draft two");
    d2.id = Some(id1.clone());
    let id2 = mail.save_draft(&d2).await.unwrap();
    assert_ne!(id1, id2);
    let drafts = h.list(UnifiedRole::Drafts);
    assert_eq!(drafts.len(), 1, "the replaced revision is gone locally");
    assert_eq!(drafts[0].subject, "Draft two");
    assert_eq!(h.emails().iter().filter(|e| e.keywords.contains("$draft")).count(), 1, "and on the server");

    // ---- send: same calls as the web client; Bcc only in the envelope; the draft is consumed
    let mut s = draft(&h.account.id, "bob@example.org", "Real send");
    s.id = Some(id2.clone());
    mail.send(&s).await.unwrap();
    {
        let st = h.fake.mock.st.lock().unwrap();
        assert_eq!(st.submissions.len(), 1);
        let sub = &st.submissions[0];
        assert_eq!(sub["identityId"], "ident1");
        assert_eq!(sub["envelope"]["mailFrom"]["email"], "alice@unlistd.xyz");
        let rcpt: Vec<&str> = sub["envelope"]["rcptTo"].as_array().unwrap().iter().filter_map(|r| r["email"].as_str()).collect();
        assert_eq!(rcpt, ["bob@example.org", "hidden@example.net"]);
        let e = st.emails.iter().find(|e| e.subject == "Real send").unwrap();
        assert!(e.keywords.iter().any(|k| k.starts_with("$pm-idem-")));
        assert_eq!(e.mailboxes, vec!["mb-sent".to_string()], "moved from Drafts to Sent by onSuccessUpdateEmail");
        assert!(!e.keywords.contains("$draft"));
        assert!(st.emails.iter().all(|e| e.subject != "Draft two"), "the old draft revision was destroyed");
    }
    let m2 = mail.clone();
    wait_until("sent copy syncs", 10, move || m2.list_messages(&MailboxRef::Unified { role: UnifiedRole::Sent }, None, 10).unwrap().items.len() == 1).await;
    assert!(h.list(UnifiedRole::Drafts).is_empty());
    // a limit from the API is surfaced with its message
    let lim = draft(&h.account.id, "bob@example.org", "LIMIT please");
    let e = mail.send(&lim).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Server);
    assert!(e.message.contains("Daily sending limit reached") && e.message.contains("send_budget_exceeded"), "{}", e.message);
    assert_eq!(h.fake.mock.st.lock().unwrap().submissions.len(), 1, "nothing was submitted");
    let mut none = draft(&h.account.id, "x@y.z", "no rcpt");
    none.to = vec![];
    none.bcc = vec![];
    assert_eq!(mail.send(&none).await.unwrap_err().code, ErrorCode::InvalidInput);

    // ---- push: new mail arrives through the SSE stream (polling would take 120 s)
    wait_until("sse connected", 10, || h.fake.mock.st.lock().unwrap().sse_connections >= 1).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let before = h.events.lock().unwrap().len();
    {
        let mut st = h.fake.mock.st.lock().unwrap();
        st.add(Email {
            mailboxes: vec!["mb-in".into()],
            subject: "Pushed".into(),
            from: (None, "p@example.com".into()),
            to: vec!["alice@unlistd.xyz".into()],
            received: 1_700_001_000,
            text: "fresh".into(),
            ..Default::default()
        });
    }
    h.fake.mock.push.send(()).unwrap();
    let m2 = mail.clone();
    wait_until("pushed message appears", 15, move || {
        m2.list_messages(&MailboxRef::Unified { role: UnifiedRole::Inbox }, None, 50).unwrap().items.iter().any(|m| m.subject == "Pushed")
    })
    .await;
    let evs = h.events.lock().unwrap()[before..].to_vec();
    assert!(evs.iter().any(|e| matches!(e, AppEvent::NewMail(n) if n.count == 1)), "new_mail event");
    assert!(evs.iter().any(|e| matches!(e, AppEvent::MessagesChanged(_))));

    // ---- 401: the session dies; the account goes to auth_error; re-login repairs it
    let old_cookie = h.secrets.get(&account_key(&h.account.id)).unwrap().unwrap();
    h.fake.mock.st.lock().unwrap().sessions.clear();
    mail.sync_now(Some(&h.account.id)).unwrap();
    let m2 = mail.clone();
    wait_until("auth_error", 15, move || m2.list_accounts().unwrap()[0].status == AccountStatus::AuthError).await;
    assert!(h.events.lock().unwrap().iter().any(|e| matches!(e, AppEvent::AccountStatus(s) if s.status == AccountStatus::AuthError)));
    let e = mail.update_account(&h.account.id, None, Some(PASSWORD), None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::TotpRequired);
    assert_eq!(h.status(), AccountStatus::AuthError, "a failed re-login changes nothing");
    let e = mail.update_account(&h.account.id, None, Some(PASSWORD), None, Some("999999")).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::TotpInvalid);
    mail.update_account(&h.account.id, Some("Alice A."), Some(PASSWORD), None, Some(TOTP)).await.unwrap();
    let new_cookie = h.secrets.get(&account_key(&h.account.id)).unwrap().unwrap();
    assert_ne!(old_cookie, new_cookie);
    let m2 = mail.clone();
    wait_until("ok again", 15, move || m2.list_accounts().unwrap()[0].status == AccountStatus::Ok).await;
    assert_eq!(mail.list_accounts().unwrap()[0].display_name, "Alice A.");
    // an on-demand call with a dead session also flags auth_error immediately
    h.fake.mock.st.lock().unwrap().sessions.clear();
    let e = mail.save_draft(&draft(&h.account.id, "bob@example.org", "after 401")).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::AuthFailed);
    assert_eq!(h.status(), AccountStatus::AuthError);

    let st = h.fake.mock.st.lock().unwrap();
    assert!(st.problems.is_empty(), "gateway rule violations: {:?}", st.problems);
    assert!(!st.password_seen_in_cookie);
}

#[tokio::test]
async fn unlisted_accounts_survive_a_restart_with_the_stored_session() {
    let fake = start_fake().await;
    let (mail, _, secrets) = new_mail(&fake);
    let acc = mail.add_unlisted_account("alice@unlistd.xyz", PASSWORD, Some(TOTP), None).await.unwrap();
    let m2 = mail.clone();
    wait_until("first sync", 20, move || m2.list_accounts().unwrap()[0].last_sync_at.is_some()).await;
    let logins = fake.mock.st.lock().unwrap().logins;
    // A second Mail over the same store and secrets (as after an app restart) must not need the password.
    let store = mail.store.clone();
    mail.shutdown();
    let sink: EventSink = Arc::new(|_| {});
    let again = Mail::with_api(store, secrets.clone(), sink, std::env::temp_dir().join("um-unl-restart"), fake.cfg.clone());
    again.start().unwrap();
    again.sync_now(Some(&acc.id)).unwrap();
    wait_until("incremental sync", 10, || again.list_accounts().unwrap()[0].status == AccountStatus::Ok).await;
    assert_eq!(fake.mock.st.lock().unwrap().logins, logins, "no new sign-in");
    assert_eq!(again.list_messages(&MailboxRef::Unified { role: UnifiedRole::Inbox }, None, 50).unwrap().items.len(), 4);
    again.shutdown();
}

