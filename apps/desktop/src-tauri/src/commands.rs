//! Tauri commands: thin wrappers over `service::Mail` (the IPC contract in docs/DESKTOP.md).

use crate::error::{AppError, AppResult};
use crate::service::Mail;
use crate::types::*;
use std::sync::Arc;
use tauri::State;
use tauri_plugin_opener::OpenerExt;

type M<'a> = State<'a, Arc<Mail>>;

#[tauri::command]
pub async fn discover_config(mail: M<'_>, email: String) -> AppResult<DiscoveredConfig> {
    mail.discover_config(&email).await
}

#[tauri::command]
pub async fn test_connection(mail: M<'_>, email: String, password: String, config: ServerConfig) -> AppResult<()> {
    mail.test_connection(&email, &password, &config).await
}

#[tauri::command]
pub async fn add_account(mail: M<'_>, email: String, display_name: String, password: String, config: ServerConfig) -> AppResult<Account> {
    mail.add_account(&email, &display_name, &password, &config).await
}

#[tauri::command]
pub async fn add_unlisted_account(
    mail: M<'_>,
    email: String,
    password: String,
    totp_code: Option<String>,
    display_name: Option<String>,
) -> AppResult<Account> {
    mail.add_unlisted_account(&email, &password, totp_code.as_deref(), display_name.as_deref()).await
}

#[tauri::command]
pub async fn remove_account(mail: M<'_>, account_id: String) -> AppResult<()> {
    mail.remove_account(&account_id).await
}

#[tauri::command]
pub async fn list_accounts(mail: M<'_>) -> AppResult<Vec<Account>> {
    mail.list_accounts()
}

#[tauri::command]
pub async fn list_folders(mail: M<'_>, account_id: Option<String>) -> AppResult<Vec<Folder>> {
    mail.list_folders(account_id.as_deref())
}

#[tauri::command]
pub async fn list_messages(mail: M<'_>, mailbox: MailboxRef, cursor: Option<String>, limit: u32) -> AppResult<Page<MessageSummary>> {
    mail.list_messages(&mailbox, cursor.as_deref(), limit)
}

#[tauri::command]
pub async fn get_message(mail: M<'_>, id: String) -> AppResult<MessageDetail> {
    mail.get_message(&id).await
}

#[tauri::command]
pub async fn load_remote_content(mail: M<'_>, id: String) -> AppResult<MessageDetail> {
    mail.load_remote_content(&id).await
}

#[tauri::command]
pub async fn set_flags(mail: M<'_>, ids: Vec<String>, unread: Option<bool>, starred: Option<bool>) -> AppResult<()> {
    mail.set_flags(&ids, unread, starred)
}

#[tauri::command]
pub async fn move_messages(mail: M<'_>, ids: Vec<String>, to: MoveTarget) -> AppResult<()> {
    mail.move_messages(&ids, &to)
}

#[tauri::command]
pub async fn delete_messages(mail: M<'_>, ids: Vec<String>) -> AppResult<()> {
    mail.delete_messages(&ids)
}

#[tauri::command]
pub async fn search(mail: M<'_>, query: String, account_id: Option<String>, cursor: Option<String>, limit: u32) -> AppResult<Page<MessageSummary>> {
    mail.search(&query, account_id.as_deref(), cursor.as_deref(), limit)
}

#[tauri::command]
pub async fn save_draft(mail: M<'_>, draft: Draft) -> AppResult<MessageId> {
    mail.save_draft(&draft).await
}

#[tauri::command]
pub async fn send(mail: M<'_>, draft: Draft) -> AppResult<()> {
    mail.send(&draft).await
}

#[tauri::command]
pub async fn save_attachment(mail: M<'_>, message_id: String, attachment_id: String, path: String) -> AppResult<()> {
    mail.save_attachment(&message_id, &attachment_id, &path).await
}

#[tauri::command]
pub async fn open_attachment(app: tauri::AppHandle, mail: M<'_>, message_id: String, attachment_id: String) -> AppResult<()> {
    let path = mail.prepare_open_attachment(&message_id, &attachment_id).await?;
    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| AppError::internal(format!("could not open the attachment: {e}")))
}

#[tauri::command]
pub async fn sync_now(mail: M<'_>, account_id: Option<String>) -> AppResult<()> {
    mail.sync_now(account_id.as_deref())
}

#[tauri::command]
pub async fn update_account(
    mail: M<'_>,
    account_id: String,
    display_name: Option<String>,
    password: Option<String>,
    config: Option<ServerConfig>,
    totp_code: Option<String>,
) -> AppResult<Account> {
    mail.update_account(&account_id, display_name.as_deref(), password.as_deref(), config.as_ref(), totp_code.as_deref()).await
}

#[tauri::command]
pub async fn list_thread(mail: M<'_>, thread_id: String) -> AppResult<Vec<MessageSummary>> {
    mail.list_thread(&thread_id).await
}

#[tauri::command]
pub async fn delete_draft(mail: M<'_>, id: String) -> AppResult<()> {
    mail.delete_draft(&id)
}

#[tauri::command]
pub async fn add_oauth_account(
    mail: M<'_>,
    provider: OAuthProvider,
    login_hint: Option<String>,
    display_name: Option<String>,
) -> AppResult<Account> {
    mail.add_oauth_account(provider, login_hint.as_deref(), display_name.as_deref()).await
}

#[tauri::command]
pub async fn cancel_oauth(mail: M<'_>) -> AppResult<()> {
    mail.cancel_oauth();
    Ok(())
}

#[tauri::command]
pub async fn reauth_oauth(mail: M<'_>, account_id: String) -> AppResult<Account> {
    mail.reauth_oauth(&account_id).await
}

/// Open a link the user confirmed in the UI. The scheme is re-validated here (http, https, mailto).
#[tauri::command]
pub async fn open_external(app: tauri::AppHandle, url: String) -> AppResult<()> {
    let url = crate::service::validate_external_url(&url)?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| AppError::internal(format!("could not open the link: {e}")))
}
