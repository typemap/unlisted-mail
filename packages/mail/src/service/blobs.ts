// Blob upload/download and EventSource proxies. Ownership is checked against Neon on every call; the mailbox's own key
// is used upstream. Responses to the browser are rebuilt here: nothing from Stalwart's headers is passed through.
import { StalwartError } from "../errors.js";
import { isRecord } from "../http.js";
import { MailServiceError, type MailContext } from "./context.js";
import { findOwnedMailbox, unwrapMailboxKey } from "./mailboxes.js";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const BLOB_ID = /^[A-Za-z0-9._~-]{1,255}$/;

/** A single URL path segment that cannot be read as `.`/`..` or smuggle a separator. Note `%2E%2E` is a dot segment too. */
export const isSafePathSegment = (s: string): boolean => s !== "" && !/^\.+$/.test(s) && !s.includes("..") && !/[\\/]/.test(s) && !s.includes("\u0000");

export interface OwnedAccount {
  mailboxId: string;
  stalwartAccountId: string;
  key: string;
}

/** The mailbox must be the user's own, active and enabled; anything else is a plain "not found". */
export async function openOwnedAccount(ctx: MailContext, userId: string, mailboxId: string): Promise<OwnedAccount> {
  const found = await findOwnedMailbox(ctx.db, userId, mailboxId);
  if (!found || found.m.provisionStatus !== "active" || found.m.disabled || !found.m.stalwartAccountId) {
    throw new MailServiceError("not_found", "Mailbox not found");
  }
  return { mailboxId, stalwartAccountId: found.m.stalwartAccountId, key: await unwrapMailboxKey(ctx, mailboxId) };
}

async function upstream(ctx: MailContext, path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const doFetch = ctx.fetch ?? ((input: string, i?: RequestInit) => fetch(input, i));
  try {
    return await doFetch(`${ctx.stalwartUrl.replace(/\/+$/, "")}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new StalwartError(timedOut ? "timeout" : "unreachable", "Stalwart is unreachable", {}, { cause: e });
  }
}

const SAFE_TYPE = /^[A-Za-z0-9!#$&^_.+-]{1,127}\/[A-Za-z0-9!#$&^_.+-]{1,127}$/;

/** Reduces a client Content-Type to `type/subtype` (no parameters). Anything odd becomes octet-stream. */
export function sanitizeMediaType(raw: string | undefined | null): string {
  const base = (raw ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return SAFE_TYPE.test(base) ? base : "application/octet-stream";
}

export async function uploadBlob(
  ctx: MailContext,
  account: OwnedAccount,
  body: ArrayBuffer,
  contentType: string | undefined | null,
): Promise<{ blobId: string; type: string; size: number }> {
  if (body.byteLength === 0) throw new MailServiceError("invalid_input", "Empty upload");
  if (body.byteLength > MAX_UPLOAD_BYTES) throw new MailServiceError("invalid_input", "Upload too large");
  let res: Response;
  try {
    res = await upstream(
      ctx,
      `/jmap/upload/${encodeURIComponent(account.stalwartAccountId)}/`,
      { method: "POST", headers: { authorization: `Bearer ${account.key}`, "content-type": sanitizeMediaType(contentType), accept: "application/json" }, body },
      60_000,
    );
  } catch (e) {
    if (e instanceof StalwartError) throw new MailServiceError("upstream_unavailable", "The mail server is unavailable");
    throw e;
  }
  if (res.status !== 200 && res.status !== 201) {
    await res.body?.cancel().catch(() => undefined);
    throw new MailServiceError("upstream_unavailable", "The mail server refused the upload");
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new MailServiceError("upstream_unavailable", "The mail server returned an invalid response");
  }
  if (!isRecord(json) || typeof json["blobId"] !== "string" || typeof json["size"] !== "number") {
    throw new MailServiceError("upstream_unavailable", "The mail server returned an invalid response");
  }
  return { blobId: json["blobId"], type: typeof json["type"] === "string" ? json["type"] : "application/octet-stream", size: json["size"] };
}

/** Plain filename for Content-Disposition: no path parts, quotes, control or non-ASCII characters. */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_").replace(/^[. ]+/, "").slice(0, 120);
  return ascii === "" ? "download" : ascii;
}

/**
 * Streams a blob to the browser as an attachment (F-03). The caller sets nothing else: the headers below are the
 * whole policy (always octet-stream + attachment + nosniff + sandbox CSP), regardless of what the mail said.
 */
export async function downloadBlob(ctx: MailContext, account: OwnedAccount, blobId: string, name: string): Promise<Response> {
  if (!BLOB_ID.test(blobId)) throw new MailServiceError("invalid_input", "Invalid blob id");
  // Dot-only or dotted ids can never name a blob and would let the upstream URL climb out of /download/<account>/.
  if (!isSafePathSegment(blobId)) return new Response(JSON.stringify({ error: { code: "not_found", message: "Blob not found" } }), { status: 404, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  const displayName = name.slice(0, 255);
  // The name only labels the download (the response headers are built here), so an unsafe one is replaced upstream.
  const upstreamName = isSafePathSegment(displayName) ? displayName : "download";
  let res: Response;
  try {
    res = await upstream(
      ctx,
      `/jmap/download/${encodeURIComponent(account.stalwartAccountId)}/${encodeURIComponent(blobId)}/${encodeURIComponent(upstreamName)}?accept=${encodeURIComponent("application/octet-stream")}`,
      { method: "GET", headers: { authorization: `Bearer ${account.key}` } },
      300_000,
    );
  } catch (e) {
    if (e instanceof StalwartError) throw new MailServiceError("upstream_unavailable", "The mail server is unavailable");
    throw e;
  }
  if (res.status === 404 || res.status === 403) {
    await res.body?.cancel().catch(() => undefined);
    throw new MailServiceError("not_found", "Blob not found");
  }
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    throw new MailServiceError("upstream_unavailable", "The mail server could not deliver the blob");
  }
  const filename = safeFilename(displayName);
  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(displayName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
    "Cache-Control": "no-store",
  });
  const length = res.headers.get("content-length");
  if (length && /^\d{1,12}$/.test(length)) headers.set("Content-Length", length);
  return new Response(res.body, { status: 200, headers });
}

/** Opens Stalwart's EventSource for one account. The caller owns the response body and the abort signal. */
export function openEventSource(ctx: MailContext, account: OwnedAccount, signal: AbortSignal): Promise<Response> {
  const doFetch = ctx.fetch ?? ((input: string, i?: RequestInit) => fetch(input, i));
  return doFetch(`${ctx.stalwartUrl.replace(/\/+$/, "")}/jmap/eventsource/?types=*&closeafter=no&ping=30`, {
    method: "GET",
    headers: { authorization: `Bearer ${account.key}`, accept: "text/event-stream" },
    signal,
    redirect: "manual",
  });
}
