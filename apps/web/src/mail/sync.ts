import { API_BASE } from "../api/client";
import type { MailStore } from "./store";

export interface SyncOptions {
  /** Seconds-level timings are injectable for tests. */
  pollMs?: number;
  pollWithPushMs?: number;
  maxBackoffMs?: number;
  eventSource?: (url: string) => EventSource;
}

/**
 * Keeps the store current: Email/changes polling always, plus server push through /jmap/events when it works.
 * Push only says "something changed"; the answer always comes from Email/changes. Returns a stop function.
 */
export function startSync(store: MailStore, opts: SyncOptions = {}): () => void {
  const pollMs = opts.pollMs ?? 20_000;
  const pollWithPushMs = opts.pollWithPushMs ?? 90_000;
  const maxBackoff = opts.maxBackoffMs ?? 30_000;
  const makeSource = opts.eventSource ?? ((url: string) => new EventSource(url, { withCredentials: true }));

  let stopped = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let kick: ReturnType<typeof setTimeout> | null = null;
  let source: EventSource | null = null;
  let pushOpen = false;
  let pushFailures = 0;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let offlineFailures = 0;

  const run = async () => {
    if (stopped) return;
    await store.sync();
    if (store.getState().online) offlineFailures = 0;
    else offlineFailures++;
    schedulePoll();
  };

  const schedulePoll = () => {
    if (stopped) return;
    if (pollTimer) clearTimeout(pollTimer);
    const online = store.getState().online;
    // Offline: back off 2s, 4s, 8s ... up to the cap. Online: the normal cadence.
    const delay = online ? (pushOpen ? pollWithPushMs : pollMs) : Math.min(maxBackoff, 2_000 * 2 ** Math.min(offlineFailures, 5));
    pollTimer = setTimeout(() => void run(), delay);
  };

  const soon = () => {
    if (stopped) return;
    if (kick) clearTimeout(kick);
    kick = setTimeout(() => void run(), 250);
  };

  const connectPush = () => {
    if (stopped || typeof EventSource === "undefined") return;
    const ids = store.getState().accounts.map((a) => a.id);
    if (!ids.length) return;
    try {
      source = makeSource(`${API_BASE}/jmap/events?mailboxIds=${ids.map(encodeURIComponent).join(",")}`);
    } catch {
      return;
    }
    source.onopen = () => {
      pushOpen = true;
      pushFailures = 0;
      soon(); // catch up on anything missed while the stream was down
    };
    source.onmessage = soon;
    source.addEventListener("state", soon);
    source.addEventListener("change", soon);
    // The relay ends the stream when the session rotates: reconnect quietly (onerror below does the work).
    source.addEventListener("closed", () => {
      pushFailures = 0;
    });
    source.onerror = () => {
      pushOpen = false;
      source?.close();
      source = null;
      pushFailures++;
      // Not available (404 before the gateway exists) or dropped: retry with backoff, polling carries on meanwhile.
      const delay = Math.min(maxBackoff * 2, 1_000 * 2 ** Math.min(pushFailures, 6)) + Math.random() * 500;
      pushTimer = setTimeout(connectPush, delay);
      schedulePoll();
    };
  };

  const onVisible = () => {
    if (document.visibilityState === "visible") soon();
  };
  const onOnline = () => soon();
  const onOffline = () => store.setConnectivity(false);

  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  schedulePoll();
  connectPush();

  return () => {
    stopped = true;
    if (pollTimer) clearTimeout(pollTimer);
    if (kick) clearTimeout(kick);
    if (pushTimer) clearTimeout(pushTimer);
    source?.close();
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
  };
}
