/**
 * IPC contract v1.1 (docs/DESKTOP.md). The data types come from the Rust-generated `./bindings` so they cannot drift;
 * this file adds the UI-side glue: ids, a generic Page, tagged events and the `Backend` command surface.
 */
import type { Account as GeneratedAccount } from "./bindings/Account";
import type { AccountStatus } from "./bindings/AccountStatus";
import type { AccountStatusEvent as AccountStatusPayload } from "./bindings/AccountStatusEvent";
import type { Draft } from "./bindings/Draft";
import type { Folder } from "./bindings/Folder";
import type { LinkRequestedEvent as LinkRequestedPayload } from "./bindings/LinkRequestedEvent";
import type { MailboxRef } from "./bindings/MailboxRef";
import type { MessageDetail } from "./bindings/MessageDetail";
import type { MessageSummary } from "./bindings/MessageSummary";
import type { MessagesChangedEvent as MessagesChangedPayload } from "./bindings/MessagesChangedEvent";
import type { MoveTarget } from "./bindings/MoveTarget";
import type { NewMailEvent as NewMailPayload } from "./bindings/NewMailEvent";
import type { ServerConfig } from "./bindings/ServerConfig";
import type { SyncProgressEvent as SyncProgressPayload } from "./bindings/SyncProgressEvent";
import type { Role } from "./bindings/Role";
import type { UnifiedRole } from "./bindings/UnifiedRole";

export type { AccountStatus, Draft, Folder, MailboxRef, MessageDetail, MessageSummary, MoveTarget, ServerConfig };

// Contract v1.3 (OAuth). Defined locally until the generated bindings carry them; once `bindings/` has
// `OAuthProvider`, `AccountAuth` and the new fields, replace each definition below with a re-export from there
// (one line each) and drop the intersections. The fields are optional here so both shapes type-check.
export type { OAuthProvider } from "./bindings/OAuthProvider";
import type { OAuthProvider } from "./bindings/OAuthProvider";
export type { AuthKind as AccountAuth } from "./bindings/AuthKind";
export type Account = GeneratedAccount;
export type OAuthErrorCode = "oauth_cancelled" | "oauth_denied" | "oauth_unavailable";
export type { Address } from "./bindings/Address";
export type { Attachment } from "./bindings/Attachment";

// Contract v1.2 additions come from the generated bindings as well.
export type { AccountType } from "./bindings/AccountType";
import type { ErrorCode as GeneratedErrorCode } from "./bindings/ErrorCode";
import type { DiscoveredConfig as GeneratedDiscoveredConfig } from "./bindings/DiscoveredConfig";
import type { AppError as GeneratedAppError } from "./bindings/AppError";
export type ErrorCode = GeneratedErrorCode | OAuthErrorCode;
/** `oauth` is set when the provider supports OAuth and a client id is compiled in. */
export type DiscoveredConfig = GeneratedDiscoveredConfig & { oauth?: OAuthProvider | null };
export type AppError = Omit<GeneratedAppError, "code"> & { code: ErrorCode };
export type { DraftAttachment } from "./bindings/DraftAttachment";
export type { Provider } from "./bindings/Provider";
export type { Security } from "./bindings/Security";

export type AccountId = string;
export type FolderId = string;
export type MessageId = string; // opaque; may change after a UIDVALIDITY reset
export type FolderRole = Role;
export type MailboxRole = UnifiedRole;
export type AppErrorCode = ErrorCode;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// ---- Events (Rust -> UI), tagged with the event name ----
export type AccountStatusEvent = { type: "account_status" } & AccountStatusPayload;
export type SyncProgressEvent = { type: "sync_progress" } & SyncProgressPayload;
export type MessagesChangedEvent = { type: "messages_changed" } & MessagesChangedPayload;
export type NewMailEvent = { type: "new_mail" } & NewMailPayload;
/** The webview refused to navigate to an external link; the UI must confirm and call `open_external`. */
export type LinkRequestedEvent = { type: "link_requested" } & LinkRequestedPayload;
export type AppEvent = AccountStatusEvent | SyncProgressEvent | MessagesChangedEvent | NewMailEvent | LinkRequestedEvent;

/** The command surface. The Tauri implementation calls `invoke`; the mock implements it in memory. */
export interface Backend {
  discoverConfig(a: { email: string }): Promise<DiscoveredConfig>;
  testConnection(a: { email: string; password: string; config: ServerConfig }): Promise<void>;
  addAccount(a: { email: string; displayName: string; password: string; config: ServerConfig }): Promise<Account>;
  /** unlisted accounts: sign in over the HTTPS API. May reject with `totp_required` / `totp_invalid` / `rate_limited`. */
  addUnlistedAccount(a: { email: string; password: string; totpCode?: string | undefined; displayName?: string | undefined }): Promise<Account>;
  /** OAuth: opens the system browser and resolves when sign-in finishes. May reject with `oauth_cancelled` / `oauth_denied` / `oauth_unavailable`. */
  addOauthAccount(a: { provider: OAuthProvider; loginHint?: string | undefined; displayName?: string | undefined }): Promise<Account>;
  /** Aborts a pending `addOauthAccount` / `reauthOauth`; that call rejects with `oauth_cancelled`. */
  cancelOauth(): Promise<void>;
  reauthOauth(a: { accountId: AccountId }): Promise<Account>;
  updateAccount(a: { accountId: AccountId; displayName?: string | undefined; password?: string | undefined; totpCode?: string | undefined; config?: ServerConfig | undefined }): Promise<Account>;
  removeAccount(a: { accountId: AccountId }): Promise<void>;
  listAccounts(): Promise<Account[]>;
  listFolders(a: { accountId?: AccountId | undefined }): Promise<Folder[]>;
  listMessages(a: { mailbox: MailboxRef; cursor?: string | undefined; limit: number }): Promise<Page<MessageSummary>>;
  listThread(a: { threadId: string }): Promise<MessageSummary[]>;
  getMessage(a: { id: MessageId }): Promise<MessageDetail>;
  loadRemoteContent(a: { id: MessageId }): Promise<MessageDetail>;
  setFlags(a: { ids: MessageId[]; unread?: boolean | undefined; starred?: boolean | undefined }): Promise<void>;
  moveMessages(a: { ids: MessageId[]; to: MoveTarget }): Promise<void>;
  deleteMessages(a: { ids: MessageId[] }): Promise<void>;
  search(a: { query: string; accountId?: AccountId | undefined; cursor?: string | undefined; limit: number }): Promise<Page<MessageSummary>>;
  saveDraft(a: { draft: Draft }): Promise<MessageId>;
  deleteDraft(a: { id: MessageId }): Promise<void>;
  send(a: { draft: Draft }): Promise<void>;
  saveAttachment(a: { messageId: MessageId; attachmentId: string; path: string }): Promise<void>;
  openAttachment(a: { messageId: MessageId; attachmentId: string }): Promise<void>;
  openExternal(a: { url: string }): Promise<void>;
  syncNow(a: { accountId?: AccountId | undefined }): Promise<void>;
  /** Subscribes to all Rust -> UI events. Resolves to the unsubscribe function. */
  subscribe(handler: (e: AppEvent) => void): Promise<() => void>;
}
