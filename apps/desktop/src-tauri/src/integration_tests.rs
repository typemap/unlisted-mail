//! End-to-end tests against a real IMAP/SMTP server (a throwaway GreenMail container).
//!
//! Start it with:
//!   docker run -d --name um-greenmail-test -p 127.0.0.1:13993:3993 -p 127.0.0.1:13465:3465 \
//!     -p 127.0.0.1:13143:3143 -p 127.0.0.1:13025:3025 \
//!     -e GREENMAIL_OPTS="-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 \
//!     -Dgreenmail.users=alice:secret@example.test,bob:secret@example.test" greenmail/standalone:2.1.3
//! and run `cargo test -- --ignored --test-threads=1`.
//! GreenMail uses a self-signed certificate; the test-only TLS switch (`tls::ACCEPT_INVALID_CERTS`)
//! is compiled out of release builds.

#![allow(clippy::single_match, clippy::cloned_ref_to_slice_refs)]

use crate::error::ErrorCode;
use crate::events::EventSink;
use crate::imap;
use crate::secrets::{account_key, MemoryStore, SecretStore};
use crate::service::Mail;
use crate::store::Store;
use crate::types::*;
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn config() -> ServerConfig {
    ServerConfig {
        imap_host: "127.0.0.1".into(),
        imap_port: 13993,
        imap_security: Security::Tls,
        smtp_host: "127.0.0.1".into(),
        smtp_port: 13465,
        smtp_security: Security::Tls,
        username: "alice".into(),
    }
}

async fn wait_until<F: FnMut() -> bool>(what: &str, secs: u64, mut f: F) {
    let end = tokio::time::Instant::now() + Duration::from_secs(secs);
    while tokio::time::Instant::now() < end {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    panic!("timed out waiting for: {what}");
}

struct Harness {
    mail: Arc<Mail>,
    events: Arc<Mutex<Vec<AppEvent>>>,
    secrets: Arc<MemoryStore>,
    account: Account,
}

impl Harness {
    fn inbox(&self) -> Vec<MessageSummary> {
        self.mail.list_messages(&MailboxRef::Unified { role: UnifiedRole::Inbox }, None, 50).unwrap().items
    }
    fn role(&self, role: UnifiedRole) -> Vec<MessageSummary> {
        self.mail.list_messages(&MailboxRef::Unified { role }, None, 50).unwrap().items
    }
}

async fn server_reset_and_setup() {
    // Drop old messages from earlier runs and make sure the folders we need exist.
    let cfg = config();
    let mut s = imap::connect(&cfg, "secret").await.expect("GreenMail must be running (see module docs)");
    for f in ["Sent", "Drafts", "Trash"] {
        let _ = s.create(f).await;
    }
    for f in ["INBOX", "Sent", "Drafts", "Trash"] {
        use futures::TryStreamExt;
        if s.select(f).await.is_ok() {
            match s.store("1:*", "+FLAGS.SILENT (\\Deleted)").await {
                Ok(st) => {
                    let _: Vec<_> = st.try_collect().await.unwrap_or_default();
                }
                Err(_) => {}
            }
            match s.expunge().await {
                Ok(e) => {
                    let _: Vec<_> = e.try_collect().await.unwrap_or_default();
                }
                Err(_) => {}
            }
        }
    }
    let _ = s.logout().await;
}

async fn harness() -> Harness {
    crate::tls::ACCEPT_INVALID_CERTS.store(true, std::sync::atomic::Ordering::Relaxed);
    server_reset_and_setup().await;
    let events: Arc<Mutex<Vec<AppEvent>>> = Arc::new(Mutex::new(vec![]));
    let sink_events = events.clone();
    let sink: EventSink = Arc::new(move |e| sink_events.lock().unwrap().push(e));
    let secrets = Arc::new(MemoryStore::default());
    let store = Arc::new(Store::open_in_memory([5; 32]).unwrap());
    let tmp = std::env::temp_dir().join(format!("um-it-{}", uuid::Uuid::new_v4()));
    let mail = Mail::new(store, secrets.clone(), sink, tmp);
    mail.test_connection("alice@example.test", "secret", &config()).await.expect("connection test");
    let account = mail.add_account("alice@example.test", "Alice", "secret", &config()).await.unwrap();
    let m2 = mail.clone();
    wait_until("initial sync", 30, move || {
        m2.list_folders(None).unwrap().iter().any(|f| f.role == Some(Role::Trash))
            && m2.list_accounts().unwrap()[0].status == AccountStatus::Ok
    })
    .await;
    Harness { mail, events, secrets, account }
}

fn draft(account: &str, to: &[&str], subject: &str, html: &str, atts: Vec<String>) -> Draft {
    Draft {
        id: None,
        account_id: account.into(),
        to: to.iter().map(|e| Address { name: None, email: (*e).into() }).collect(),
        cc: vec![],
        bcc: vec![],
        subject: subject.into(),
        html: Some(html.into()),
        text: "plain body unique-token-zebra".into(),
        in_reply_to: None,
        forward_of: None,
        attachments: atts.into_iter().map(|path| DraftAttachment::Path { path }).collect(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs a GreenMail container on 127.0.0.1:13993/13465 (see module docs)"]
async fn greenmail_end_to_end() {
    // Wrong credentials are reported as auth_failed and nothing is stored.
    crate::tls::ACCEPT_INVALID_CERTS.store(true, std::sync::atomic::Ordering::Relaxed);
    let probe = Mail::new(
        Arc::new(Store::open_in_memory([1; 32]).unwrap()),
        Arc::new(MemoryStore::default()),
        crate::events::noop_sink(),
        std::env::temp_dir().join("um-probe"),
    );
    let err = probe.test_connection("alice@example.test", "wrong-password", &config()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::AuthFailed, "{err:?}");

    let h = harness().await;
    assert_eq!(h.account.provider, Provider::Custom);
    let folders = h.mail.list_folders(Some(&h.account.id)).unwrap();
    for role in [Role::Inbox, Role::Sent, Role::Drafts, Role::Trash] {
        assert!(folders.iter().any(|f| f.role == Some(role)), "missing role {role:?}");
    }

    // ---- send (SMTP) with an attachment, to ourselves; arrives through IDLE push ----
    let dir = std::env::temp_dir().join(format!("um-att-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("report.txt");
    std::fs::write(&file, b"attachment payload 123").unwrap();
    let exe = dir.join("tool.exe");
    std::fs::write(&exe, b"MZ not really").unwrap();
    let html = r#"<p>Hello <b>Alice</b></p><script>alert(1)</script><img src="https://tracker.example/pixel.gif"><a href="javascript:evil()">x</a>"#;
    h.mail
        .send(&draft(&h.account.id, &["alice@example.test"], "Quarterly numbers", html, vec![file.to_string_lossy().into(), exe.to_string_lossy().into()]))
        .await
        .unwrap();
    let hh = &h;
    wait_until("message to arrive in INBOX", 30, || hh.inbox().len() == 1).await;
    wait_until("Sent copy appended", 30, || hh.role(UnifiedRole::Sent).len() == 1).await;
    assert!(
        h.events.lock().unwrap().iter().any(|e| matches!(e, AppEvent::NewMail(n) if n.count >= 1)),
        "new_mail event expected"
    );
    // ... and a notification-friendly event ordering: account status events were emitted.
    assert!(h.events.lock().unwrap().iter().any(|e| matches!(e, AppEvent::AccountStatus(s) if s.status == AccountStatus::Ok)));

    // ---- read: sanitized HTML, attachments, remote content ----
    let summary = h.inbox().remove(0);
    assert_eq!(summary.subject, "Quarterly numbers");
    assert!(summary.unread);
    let d = h.mail.get_message(&summary.id).await.unwrap();
    let html_out = d.html.clone().unwrap();
    assert!(html_out.contains("<b>Alice</b>"));
    assert!(!html_out.contains("script") && !html_out.contains("javascript:") && !html_out.contains("tracker.example"));
    assert_eq!(d.remote_content_blocked, 1);
    assert_eq!(d.attachments.iter().filter(|a| !a.inline).count(), 2);
    assert!(d.attachments.iter().any(|a| a.filename == "report.txt" && a.size == 22));
    let allowed = h.mail.load_remote_content(&summary.id).await.unwrap();
    assert_eq!(allowed.remote_content_blocked, 0);
    assert!(allowed.html.unwrap().contains("https://tracker.example/pixel.gif"));
    // Consent is persisted per message.
    let again = h.mail.get_message(&summary.id).await.unwrap();
    assert!(again.remote_content_allowed && again.remote_content_blocked == 0);

    // ---- attachments: save, open (temp), refuse executables ----
    let att = d.attachments.iter().find(|a| a.filename == "report.txt").unwrap();
    let out = dir.join("saved.txt");
    h.mail.save_attachment(&summary.id, &att.id, out.to_str().unwrap()).await.unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), b"attachment payload 123");
    let tmp_path = h.mail.prepare_open_attachment(&summary.id, &att.id).await.unwrap();
    assert_eq!(std::fs::read(tmp_path).unwrap(), b"attachment payload 123");
    let exe_att = d.attachments.iter().find(|a| a.filename == "tool.exe").unwrap();
    let e = h.mail.prepare_open_attachment(&summary.id, &exe_att.id).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidInput);
    assert!(h.mail.save_attachment(&summary.id, &att.id, "relative/path.txt").await.is_err());

    // ---- search (local FTS over body text) ----
    let found = h.mail.search("zebra", None, None, 10).unwrap();
    assert_eq!(found.items.len(), 1, "only bodies already fetched are searchable (inbox copy): {:?}", found.items.iter().map(|m| &m.subject).collect::<Vec<_>>());
    assert_eq!(h.mail.search("nonexistentword", None, None, 10).unwrap().items.len(), 0);

    let orig_uid = h.mail.store.get_message_row(summary.id.parse().unwrap()).unwrap().uid;
    // ---- flags both ways ----
    h.mail.set_flags(&[summary.id.clone()], Some(false), Some(true)).unwrap();
    assert!(!h.inbox()[0].unread && h.inbox()[0].starred, "optimistic local update");
    let mut ok = false;
    for _ in 0..60 {
        if flagged(&h).await == 1 {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(ok, "flags must reach the server");
    // Server-side change comes back: mark unread on the server, then sync.
    {
        let mut s = h.mail.session_for(&h.account.id).await.unwrap().0;
        imap::select(&mut s, "INBOX").await.unwrap();
        imap::store_flag(&mut s, orig_uid, "\\Seen", false).await.unwrap();
        let _ = s.logout().await;
    }
    h.mail.sync_now(Some(&h.account.id)).unwrap();
    wait_until("server unread flag to sync down", 20, || hh.inbox()[0].unread).await;

    // ---- UIDVALIDITY change wipes and re-syncs the folder ----
    let inbox_folder = h.mail.store.folder_by_role(&h.account.id, Role::Inbox).unwrap().unwrap();
    h.mail.store.set_folder_state(inbox_folder.id, Some(1), None, inbox_folder.floor_uid).unwrap();
    h.mail.sync_now(Some(&h.account.id)).unwrap();
    wait_until("UIDVALIDITY reset to settle", 20, || {
        hh.mail.store.get_folder(inbox_folder.id).map(|f| f.uidvalidity != Some(1)).unwrap_or(false) && hh.inbox().len() == 1
    })
    .await;

    let summary = h.inbox().remove(0); // ids change after a UIDVALIDITY reset
    // ---- drafts: save, replace (no duplicates) ----
    let mut dr = draft(&h.account.id, &["bob@example.test"], "Draft subject", "<p>wip</p>", vec![]);
    let id1 = h.mail.save_draft(&dr).await.unwrap();
    assert_eq!(h.role(UnifiedRole::Drafts).len(), 1);
    dr.id = Some(id1.clone());
    dr.subject = "Draft subject v2".into();
    let id2 = h.mail.save_draft(&dr).await.unwrap();
    assert_ne!(id1, id2);
    let drafts = h.role(UnifiedRole::Drafts);
    assert_eq!(drafts.len(), 1, "old draft replaced");
    assert_eq!(drafts[0].subject, "Draft subject v2");

    // ---- reply threading headers ----
    let mut reply = draft(&h.account.id, &["alice@example.test"], "Re: Quarterly numbers", "<p>reply</p>", vec![]);
    reply.in_reply_to = Some(summary.id.clone());
    h.mail.send(&reply).await.unwrap();
    wait_until("reply to arrive", 30, || hh.inbox().len() == 2).await;
    let replies = h.inbox();
    let r = replies.iter().find(|m| m.subject.starts_with("Re:")).unwrap();
    assert_eq!(r.thread_id, h.mail.get_message(&summary.id).await.unwrap().message_id_header.unwrap(), "reply joins the original thread");

    // ---- delete_draft + forward copies attachments + thread listing ----
    h.mail.delete_draft(&id2).unwrap();
    assert!(h.role(UnifiedRole::Drafts).is_empty());
    wait_until("draft expunged on server", 20, || {
        hh.mail.sync_now(None).ok();
        hh.mail.store.pending_ops(&hh.account.id).unwrap().is_empty()
    })
    .await;
    assert!(h.mail.delete_draft(&summary.id).is_err(), "only drafts can be discarded");
    let mut fwd = draft(&h.account.id, &["alice@example.test"], "Fwd: Quarterly numbers", "<p>fyi</p>", vec![]);
    fwd.forward_of = Some(summary.id.clone());
    h.mail.send(&fwd).await.unwrap();
    wait_until("forward to arrive", 30, || hh.inbox().len() == 3).await;
    let fwd_msg = h.inbox().into_iter().find(|m| m.subject.starts_with("Fwd:")).unwrap();
    let fd = h.mail.get_message(&fwd_msg.id).await.unwrap();
    assert!(fd.attachments.iter().any(|a| a.filename == "report.txt"), "forward carries the original attachment");
    let thread = h.mail.list_thread(&fwd_msg.thread_id).await.unwrap();
    assert!(thread.iter().any(|m| m.id == fwd_msg.id));
    let orig_thread = h.mail.list_thread(&h.mail.get_message(&summary.id).await.unwrap().message_id_header.unwrap()).await.unwrap();
    assert!(orig_thread.iter().any(|m| m.id == summary.id), "root message is part of its own thread");

    // ---- update_account: bad password rejected and nothing changes ----
    let err = h.mail.update_account(&h.account.id, None, Some("wrong"), None, None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::AuthFailed);
    let upd = h.mail.update_account(&h.account.id, Some("Alice A."), Some("secret"), None, None).await.unwrap();
    assert_eq!(upd.display_name, "Alice A.");
    let h2 = hh;
    wait_until("worker restarted", 30, || h2.mail.list_accounts().unwrap()[0].status == AccountStatus::Ok).await;

    // ---- move to trash, then permanent delete from trash ----
    h.mail.delete_messages(&[r.id.clone()]).unwrap();
    assert_eq!(h.inbox().len(), 2, "optimistic removal");
    wait_until("message in Trash", 30, || hh.role(UnifiedRole::Trash).len() == 1).await;
    let in_trash = h.role(UnifiedRole::Trash).remove(0);
    h.mail.delete_messages(&[in_trash.id]).unwrap();
    wait_until("permanent delete synced", 20, || {
        hh.mail.sync_now(None).ok();
        hh.role(UnifiedRole::Trash).is_empty()
    })
    .await;
    // Archive without an Archive folder is a clear error, not a silent no-op.
    let err = h.mail.move_messages(&[summary.id.clone()], &MoveTarget::Role { role: Role::Archive }).unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);

    // ---- deletion on the server propagates ----
    {
        let mut s = h.mail.session_for(&h.account.id).await.unwrap().0;
        imap::select(&mut s, "INBOX").await.unwrap();
        imap::delete_uid(&mut s, orig_uid).await.unwrap();
        let _ = s.logout().await;
    }
    h.mail.sync_now(Some(&h.account.id)).unwrap();
    wait_until("server-side expunge to sync down", 20, || hh.inbox().len() == 1).await;

    // ---- offline reading: a fetched body stays readable with no credentials / connection ----
    let sent = h.role(UnifiedRole::Sent).remove(0);
    let first = h.mail.get_message(&sent.id).await.unwrap();
    h.secrets.delete(&account_key(&h.account.id)).unwrap();
    let again = h.mail.get_message(&sent.id).await.unwrap();
    assert_eq!(first.html, again.html);

    // ---- remove account clears local data and the secret ----
    h.mail.remove_account(&h.account.id).await.unwrap();
    assert!(h.mail.list_accounts().unwrap().is_empty());
    assert!(h.mail.list_folders(None).unwrap().is_empty());
    assert!(h.secrets.get(&account_key(&h.account.id)).unwrap().is_none());
    assert_eq!(h.mail.search("zebra", None, None, 5).unwrap().items.len(), 0);
    h.mail.shutdown();
    let _ = std::fs::remove_dir_all(dir);
}

async fn flagged(h: &Harness) -> usize {
    let mut s = h.mail.session_for(&h.account.id).await.unwrap().0;
    imap::select(&mut s, "INBOX").await.unwrap();
    let n = s.uid_search("SEEN FLAGGED").await.unwrap().len();
    let _ = s.logout().await;
    n
}
