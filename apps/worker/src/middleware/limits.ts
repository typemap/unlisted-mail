// Per-session limits for the mail routes.
//  - request rate: atomic fixed-window counter in Neon (`rate_limits`), shared by all isolates;
//  - concurrency (SSE streams, uploads): counted in the isolate. A Worker isolate only sees its own connections, so this
//    bounds what one session can hold open per isolate; it is a cheap guard, not a global guarantee.
import type { Context } from "hono";
import { accountKeyHash, consumeBudget, type Scope } from "@pm/auth";
import { getAuth } from "../auth/context.js";
import type { AppEnv } from "../env.js";

export const SESSION_LIMITS = {
  /** `POST /jmap` requests per session per minute. */
  jmapPerMinute: 120,
  /** `POST /jmap/upload/*` per session per minute. */
  uploadPerMinute: 20,
  /** Admin `POST` routes (domains, verify, mailboxes, aliases, reconcile) per session per minute. */
  adminPostPerMinute: 30,
  /** `/browser-sync` requests (any method) per USER per minute, all of the user's sessions together. */
  browserSyncPerMinute: 60,
  /** Open `/jmap/events` streams per session (per isolate). */
  maxStreams: 5,
  /** Uploads in flight per session (per isolate). */
  maxUploads: 2,
} as const;

export type RateDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** Counts one request of the current session against `max` per minute. Throws RateLimitUnavailableError if the store is down (fail closed). */
export async function takeSessionRequest(c: Context<AppEnv>, scope: Extract<Scope, "jmap:req" | "upload:req" | "admin:req">, max: number): Promise<RateDecision> {
  const auth = await getAuth(c);
  const keyHash = await accountKeyHash(auth.sessionSecret, `${scope}:${c.get("session").id}`);
  return consumeBudget(auth.db, auth.now(), { scope, keyHash, amount: 1, max, windowMs: 60_000 });
}

/** Like takeSessionRequest, but keyed on the session's USER, so opening more sessions does not raise the budget. Fails closed. */
export async function takeUserRequest(c: Context<AppEnv>, scope: Extract<Scope, "sync:req">, max: number): Promise<RateDecision> {
  const auth = await getAuth(c);
  const keyHash = await accountKeyHash(auth.sessionSecret, `${scope}:${c.get("session").userId}`);
  return consumeBudget(auth.db, auth.now(), { scope, keyHash, amount: 1, max, windowMs: 60_000 });
}

const open = new Map<string, number>();

/** Returns a release function, or null when the session already holds `max` of this kind. Release is idempotent. */
export function acquireSlot(kind: "stream" | "upload", sessionId: string, max: number): (() => void) | null {
  const key = `${kind}:${sessionId}`;
  const n = open.get(key) ?? 0;
  if (n >= max) return null;
  open.set(key, n + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (open.get(key) ?? 1) - 1;
    if (left <= 0) open.delete(key);
    else open.set(key, left);
  };
}
