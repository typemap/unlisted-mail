//! Smoke test against the real hosted API. Ignored by default; run with
//! `UNLISTED_LIVE_ENV=<file with UNLISTED_LIVE_EMAIL / UNLISTED_LIVE_PASSWORD> cargo test --lib live_ -- --ignored --nocapture`.
//! Use a throwaway account: it sends one message to itself.

use crate::events::EventSink;
use crate::secrets::MemoryStore;
use crate::service::Mail;
use crate::store::Store;
use crate::types::*;
use crate::unlisted::api::ApiConfig;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn creds() -> (String, String) {
    let path = std::env::var("UNLISTED_LIVE_ENV").expect("UNLISTED_LIVE_ENV");
    let text = std::fs::read_to_string(path).expect("read creds");
    let get = |k: &str| {
        text.lines().find_map(|l| l.strip_prefix(&format!("{k}="))).map(|v| v.trim().to_string()).expect(k)
    };
    (get("UNLISTED_LIVE_EMAIL"), get("UNLISTED_LIVE_PASSWORD"))
}

async fn until<F: FnMut() -> bool>(what: &str, secs: u64, mut f: F) {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(secs) {
        if f() {
            println!("ok: {what} ({} ms)", start.elapsed().as_millis());
            return;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("timed out: {what}");
}

#[tokio::test]
#[ignore]
async fn live_unlisted_end_to_end() {
    let (email, password) = creds();
    let events: Arc<Mutex<Vec<AppEvent>>> = Arc::new(Mutex::new(vec![]));
    let ev = events.clone();
    let sink: EventSink = Arc::new(move |e| ev.lock().unwrap().push(e));
    let store = Arc::new(Store::open_in_memory([9; 32]).unwrap());
    let tmp = std::env::temp_dir().join(format!("um-live-{}", uuid::Uuid::new_v4()));
    let mail = Mail::with_api(store, Arc::new(MemoryStore::default()), sink, tmp, ApiConfig::production());

    let cfg = mail.discover_config(&email).await.unwrap();
    assert_eq!(cfg.account_type, AccountType::Unlisted);

    let account = mail.add_unlisted_account(&email, &password, None, Some("Desktop Test")).await.unwrap();
    println!("ok: signed in as {}", account.email);
    let m = mail.clone();
    until("initial sync with roles", 60, move || {
        let f = m.list_folders(None).unwrap();
        [Role::Inbox, Role::Sent, Role::Drafts, Role::Trash].iter().all(|r| f.iter().any(|x| x.role == Some(*r)))
            && m.list_accounts().unwrap()[0].status == AccountStatus::Ok
    })
    .await;

    // Draft save + delete.
    let addr = Address { name: None, email: email.clone() };
    let mut d = Draft {
        id: None,
        account_id: account.id.clone(),
        to: vec![addr.clone()],
        cc: vec![],
        bcc: vec![],
        subject: "live draft".into(),
        html: None,
        text: "draft body".into(),
        in_reply_to: None,
        forward_of: None,
        attachments: vec![],
    };
    let draft_id = mail.save_draft(&d).await.unwrap();
    println!("ok: draft saved");
    mail.delete_draft(&draft_id).unwrap();
    println!("ok: draft deleted");

    // Send to self and wait for it in the inbox.
    let token = uuid::Uuid::new_v4().simple().to_string();
    d.subject = format!("desktop live {token}");
    d.text = format!("hello from the desktop client {token}");
    d.html = Some(format!("<p>hello <b>{token}</b> <a href=\"https://example.com\">link</a></p>"));
    mail.send(&d).await.unwrap();
    println!("ok: sent");
    let m = mail.clone();
    let subj = d.subject.clone();
    until("message arrives in inbox", 120, move || {
        m.list_messages(&MailboxRef::Unified { role: UnifiedRole::Inbox }, None, 50).unwrap().items.iter().any(|x| x.subject == subj)
    })
    .await;
    let m = mail.clone();
    let subj = d.subject.clone();
    until("copy in Sent", 60, move || {
        m.list_messages(&MailboxRef::Unified { role: UnifiedRole::Sent }, None, 50).unwrap().items.iter().any(|x| x.subject == subj)
    })
    .await;

    let msg = mail
        .list_messages(&MailboxRef::Unified { role: UnifiedRole::Inbox }, None, 50)
        .unwrap()
        .items
        .into_iter()
        .find(|x| x.subject == d.subject)
        .unwrap();
    let detail = mail.get_message(&msg.id).await.unwrap();
    assert!(detail.text.unwrap_or_default().contains(&token) || detail.html.clone().unwrap_or_default().contains(&token));
    assert!(detail.html.unwrap_or_default().contains("noopener"));
    println!("ok: body read and sanitized");

    mail.set_flags(std::slice::from_ref(&msg.id), Some(false), Some(true)).unwrap();
    mail.move_messages(std::slice::from_ref(&msg.id), &MoveTarget::Role { role: Role::Trash }).unwrap();
    let m = mail.clone();
    let subj = d.subject.clone();
    until("moved to Trash", 30, move || {
        m.list_messages(&MailboxRef::Unified { role: UnifiedRole::Trash }, None, 50).unwrap().items.iter().any(|x| x.subject == subj)
    })
    .await;
    // Give the outbox time to push the changes before signing out.
    tokio::time::sleep(Duration::from_secs(5)).await;
    let errors: Vec<String> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            AppEvent::AccountStatus(s) if s.status == AccountStatus::Error || s.status == AccountStatus::AuthError => {
                Some(format!("{s:?}"))
            }
            _ => None,
        })
        .collect();
    assert!(errors.is_empty(), "status errors: {errors:?}");

    mail.remove_account(&account.id).await.unwrap();
    println!("ok: signed out and removed");
}
