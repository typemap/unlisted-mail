import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { AppError, AppErrorCode, AppEvent, Backend } from "./types";

/** True inside the Tauri webview. */
export function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const EVENT_NAMES = ["account_status", "sync_progress", "messages_changed", "new_mail", "link_requested"] as const;

const CODES: AppErrorCode[] = [
  "auth_failed",
  "network",
  "tls",
  "not_found",
  "invalid_input",
  "server",
  "storage",
  "cancelled",
  "internal",
  "totp_required",
  "totp_invalid",
  "rate_limited",
  "oauth_cancelled",
  "oauth_denied",
  "oauth_unavailable",
];

export function isAppError(e: unknown): e is AppError {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as { code?: unknown }).code === "string" &&
    typeof (e as { message?: unknown }).message === "string"
  );
}

/** Normalises whatever `invoke` rejected with into an AppError. */
export function toAppError(e: unknown): AppError {
  if (isAppError(e)) return CODES.includes(e.code) ? e : { code: "internal", message: e.message };
  if (typeof e === "string") return { code: "internal", message: e };
  if (e instanceof Error) return { code: "internal", message: e.message };
  return { code: "internal", message: "Something went wrong." };
}

const CODE_TITLE: Record<AppErrorCode, string> = {
  auth_failed: "Sign-in was rejected",
  network: "Can't reach the server",
  tls: "Secure connection failed",
  not_found: "Not found",
  invalid_input: "Check the details",
  server: "The mail server reported an error",
  storage: "Local storage problem",
  cancelled: "Cancelled",
  internal: "Something went wrong",
  totp_required: "Verification code needed",
  totp_invalid: "That code was not accepted",
  rate_limited: "Too many attempts",
  oauth_cancelled: "Sign-in cancelled",
  oauth_denied: "You didn't allow access",
  oauth_unavailable: "Sign-in isn't available",
};

/** Seconds to wait after `rate_limited`: the `retryAfterSeconds` field, else a "NNN seconds" mention in the message. */
export function retryAfterSeconds(e: unknown): number | null {
  const ae = toAppError(e);
  if (typeof ae.retryAfterSeconds === "number" && Number.isFinite(ae.retryAfterSeconds) && ae.retryAfterSeconds > 0) return Math.ceil(ae.retryAfterSeconds);
  const m = /(\d+)\s*(?:s\b|sec)/i.exec(ae.message);
  return m?.[1] ? Number(m[1]) : null;
}

export function errorTitle(e: unknown): string {
  return CODE_TITLE[toAppError(e).code];
}
export function errorMessage(e: unknown): string {
  return toAppError(e).message;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toAppError(e);
  }
}

/** Backend over Tauri `invoke`. Argument objects map to the Rust command parameters (camelCase). */
export const tauriBackend: Backend = {
  discoverConfig: (a) => call("discover_config", a),
  testConnection: (a) => call("test_connection", a),
  addAccount: (a) => call("add_account", a),
  addUnlistedAccount: (a) => call("add_unlisted_account", a),
  addOauthAccount: (a) => call("add_oauth_account", a),
  cancelOauth: () => call("cancel_oauth"),
  reauthOauth: (a) => call("reauth_oauth", a),
  updateAccount: (a) => call("update_account", a),
  removeAccount: (a) => call("remove_account", a),
  listAccounts: () => call("list_accounts"),
  listFolders: (a) => call("list_folders", a),
  listMessages: (a) => call("list_messages", a),
  listThread: (a) => call("list_thread", a),
  getMessage: (a) => call("get_message", a),
  loadRemoteContent: (a) => call("load_remote_content", a),
  setFlags: (a) => call("set_flags", a),
  moveMessages: (a) => call("move_messages", a),
  deleteMessages: (a) => call("delete_messages", a),
  search: (a) => call("search", a),
  saveDraft: (a) => call("save_draft", a),
  deleteDraft: (a) => call("delete_draft", a),
  send: (a) => call("send", a),
  saveAttachment: (a) => call("save_attachment", a),
  openAttachment: (a) => call("open_attachment", a),
  openExternal: (a) => call("open_external", a),
  syncNow: (a) => call("sync_now", a),
  async subscribe(handler) {
    const offs: UnlistenFn[] = await Promise.all(
      EVENT_NAMES.map((name) =>
        listen<Record<string, unknown>>(name, (ev) => handler({ type: name, ...ev.payload } as AppEvent)),
      ),
    );
    return () => offs.forEach((off) => off());
  },
};

let override: Backend | null = null;
let loading: Promise<Backend> | null = null;

/** Test hook: install a backend (e.g. a fresh mock) and drop the cached one. */
export function setBackend(b: Backend | null): void {
  override = b;
  loading = null;
}

function load(): Promise<Backend> {
  if (override) return Promise.resolve(override);
  loading ??=
    !inTauri() || import.meta.env.VITE_IPC === "mock"
      ? import("./mock").then((m) => m.getMockBackend())
      : Promise.resolve(tauriBackend);
  return loading;
}

/** True when the UI is talking to the in-memory mock rather than Rust. */
export function usingMock(): boolean {
  return override !== null || !inTauri() || import.meta.env.VITE_IPC === "mock";
}

/** The backend as the UI sees it: same shape as `Backend`, resolved lazily so the mock stays out of the Tauri path. */
export const ipc: Backend = new Proxy({} as Backend, {
  get(_t, prop: string) {
    // The cast is the single untyped hop: `prop` is a Backend method name by construction.
    return (...args: unknown[]) =>
      load().then((b) => (b as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]?.(...args));
  },
});
