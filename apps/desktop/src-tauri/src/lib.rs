//! unlisted Mail desktop backend (Tauri 2). See docs/DESKTOP.md for the design and IPC contract.

pub mod autoconfig;
pub mod commands;
pub mod error;
pub mod events;
pub mod imap;
pub mod mime;
pub mod oauth;
pub mod presets;
pub mod sanitize;
pub mod secrets;
pub mod service;
pub mod smtp;
pub mod store;
pub mod sync;
pub mod tls;
pub mod types;
pub mod unlisted;

#[cfg(test)]
mod integration_tests;
#[cfg(test)]
mod unlisted_tests;
#[cfg(test)]
mod live_tests;

use std::sync::Arc;
use tauri::Manager;

fn init_tracing() {
    use tracing_subscriber::EnvFilter;
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn,unlisted_mail_lib=info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).with_target(false).try_init();
}

/// Decide whether the webview may navigate to `url`. Internal app/iframe URLs pass; http(s)/mailto are
/// denied and forwarded to the UI as `link_requested` (the UI confirms, then calls `open_external`).
pub fn guard_navigation(url: &url::Url, sink: &events::EventSink) -> bool {
    match url.scheme() {
        "tauri" | "about" | "data" | "blob" => true,
        "http" | "https" => {
            let host = url.host_str().unwrap_or("");
            if host == "tauri.localhost" || host == "ipc.localhost" {
                return true;
            }
            if cfg!(debug_assertions) && host == "127.0.0.1" && url.port() == Some(1420) {
                return true;
            }
            sink(types::AppEvent::LinkRequested(types::LinkRequestedEvent { url: url.to_string() }));
            false
        }
        "mailto" => {
            sink(types::AppEvent::LinkRequested(types::LinkRequestedEvent { url: url.to_string() }));
            false
        }
        _ => false,
    }
}

pub fn run() {
    init_tracing();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let secrets: Arc<dyn secrets::SecretStore> = Arc::new(secrets::KeyringStore);
            let key = secrets::load_or_create_db_key(secrets.as_ref())?;
            let store = Arc::new(store::Store::open(&data_dir.join("mail.store"), key)?);

            let handle = app.handle().clone();
            let sink: events::EventSink = Arc::new(move |e| {
                events::emit_tauri(&handle, &e);
                if let types::AppEvent::NewMail(n) = &e {
                    use tauri_plugin_notification::NotificationExt;
                    // Counts only: never put sender or subject text into OS notifications.
                    let body = if n.count == 1 { "1 new message".to_string() } else { format!("{} new messages", n.count) };
                    let _ = handle.notification().builder().title("unlisted Mail").body(body).show();
                }
            });
            // The main window is built here (not from config) so link handling can be guarded: mail
            // content must never navigate or open windows inside the app.
            let nav_sink = sink.clone();
            let win_sink = sink.clone();
            let cfg = app.config().app.windows.first().cloned().ok_or("no window configured")?;
            tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?
                .on_navigation(move |url| guard_navigation(url, &nav_sink))
                .on_new_window(move |url, _features| {
                    let _ = guard_navigation(&url, &win_sink);
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;
            let temp = std::env::temp_dir().join("unlisted-mail-open");
            let opener_handle = app.handle().clone();
            // The sign-in page opens in the system default browser, never in a webview.
            let opener: oauth::BrowserOpener = Arc::new(move |url: &str| {
                use tauri_plugin_opener::OpenerExt;
                opener_handle
                    .opener()
                    .open_url(url, None::<&str>)
                    .map_err(|_| error::AppError::internal("could not open the system browser"))
            });
            let oauth_rt = oauth::OAuthRuntime::new(oauth::Registry::compiled(), opener);
            let mail = service::Mail::with_oauth(store.clone(), secrets, sink, temp, unlisted::api::ApiConfig::from_env(), oauth_rt);
            app.manage(mail.clone());
            tauri::async_runtime::spawn(async move {
                if let Err(e) = mail.start() {
                    tracing::error!("could not start sync: {}", e.message);
                }
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    if let Err(e) = store.flush() {
                        tracing::warn!("store flush failed: {}", e.message);
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::discover_config,
            commands::test_connection,
            commands::add_account,
            commands::add_unlisted_account,
            commands::remove_account,
            commands::list_accounts,
            commands::list_folders,
            commands::list_messages,
            commands::get_message,
            commands::load_remote_content,
            commands::set_flags,
            commands::move_messages,
            commands::delete_messages,
            commands::search,
            commands::save_draft,
            commands::send,
            commands::save_attachment,
            commands::open_attachment,
            commands::sync_now,
            commands::update_account,
            commands::list_thread,
            commands::delete_draft,
            commands::open_external,
            commands::add_oauth_account,
            commands::cancel_oauth,
            commands::reauth_oauth,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build the application");
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(mail) = handle.try_state::<Arc<service::Mail>>() {
                mail.shutdown();
            }
        }
    });
}
