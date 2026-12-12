//! Event sink abstraction so the engine can run with or without a Tauri app (tests).

use crate::types::AppEvent;
use std::sync::Arc;

pub type EventSink = Arc<dyn Fn(AppEvent) + Send + Sync>;

pub fn noop_sink() -> EventSink {
    Arc::new(|_| {})
}

pub fn event_name(e: &AppEvent) -> &'static str {
    match e {
        AppEvent::AccountStatus(_) => "account_status",
        AppEvent::SyncProgress(_) => "sync_progress",
        AppEvent::MessagesChanged(_) => "messages_changed",
        AppEvent::NewMail(_) => "new_mail",
        AppEvent::LinkRequested(_) => "link_requested",
    }
}

/// Emit an event to the webview via Tauri.
pub fn emit_tauri(app: &tauri::AppHandle, e: &AppEvent) {
    use tauri::Emitter;
    let name = event_name(e);
    let res = match e {
        AppEvent::AccountStatus(p) => app.emit(name, p),
        AppEvent::SyncProgress(p) => app.emit(name, p),
        AppEvent::MessagesChanged(p) => app.emit(name, p),
        AppEvent::NewMail(p) => app.emit(name, p),
        AppEvent::LinkRequested(p) => app.emit(name, p),
    };
    if let Err(err) = res {
        tracing::warn!(event = name, "failed to emit event: {err}");
    }
}
