// Opt-in, end-to-end-encrypted browser sync (docs/API_MAIL.md, Browser sync). The desktop browser encrypts its
// settings/bookmarks/history before upload; this route stores and returns the opaque blob and never decodes it.
// Nothing about the blob (content or size) is logged.
import { Hono } from "hono";
import { z } from "zod";
import { BROWSER_SYNC_MAX_REVISION, deleteBrowserSync, getBrowserSync, putBrowserSync } from "@pm/auth";
import { schema } from "@pm/database";
import { getAuth } from "../auth/context.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { SESSION_LIMITS, takeUserRequest } from "../middleware/limits.js";
import { requireSession } from "../middleware/session.js";

/** Largest decoded blob (4 MiB). */
export const BROWSER_SYNC_MAX_BYTES = schema.BROWSER_SYNC_MAX_BYTES;
/** Longest base64 text of a blob that fits BROWSER_SYNC_MAX_BYTES. */
const MAX_BASE64_CHARS = 4 * Math.ceil(BROWSER_SYNC_MAX_BYTES / 3);
/** Request body limit of `PUT /browser-sync`: the largest base64 plus room for the JSON around it (see bodyLimitFor). */
export const BROWSER_SYNC_BODY_BYTES = MAX_BASE64_CHARS + 64 * 1024;

const putBody = z
  .object({
    baseRevision: z.int().min(0).max(BROWSER_SYNC_MAX_REVISION - 1),
    data: z.string(),
  })
  .strict();

// Only the alphabet and trailing padding; length % 4 is checked separately (a simple class loop stays linear on 5.6 MB).
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Validates a PUT body. 413 when the decoded blob exceeds 4 MiB, 400 for anything malformed (including an empty blob). */
export function parseBrowserSyncBody(raw: unknown): { baseRevision: number; data: string } {
  const parsed = putBody.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "invalid_request", "Request body is invalid");
  const { baseRevision, data } = parsed.data;
  if (data.length > MAX_BASE64_CHARS) throw new ApiError(413, "payload_too_large", "Sync data too large");
  if (data.length === 0 || data.length % 4 !== 0 || !BASE64.test(data)) throw new ApiError(400, "invalid_request", "data must be standard base64");
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if ((data.length / 4) * 3 - padding > BROWSER_SYNC_MAX_BYTES) throw new ApiError(413, "payload_too_large", "Sync data too large");
  return { baseRevision, data };
}

async function limit(c: Parameters<typeof takeUserRequest>[0]): Promise<void> {
  const rate = await takeUserRequest(c, "sync:req", SESSION_LIMITS.browserSyncPerMinute);
  if (!rate.allowed) throw new ApiError(429, "rate_limited", "Too many requests. Try again later.", { "Retry-After": String(rate.retryAfterSeconds) });
}

export const browserSyncRoutes = new Hono<AppEnv>();

browserSyncRoutes.get("/browser-sync", requireSession, async (c) => {
  await limit(c);
  const auth = await getAuth(c);
  const row = await getBrowserSync(auth.db, c.get("session").userId);
  if (!row) throw new ApiError(404, "not_found", "Nothing stored");
  return c.json({ revision: row.revision, updatedAt: row.updatedAt.toISOString(), data: row.data });
});

browserSyncRoutes.put("/browser-sync", requireSession, async (c) => {
  await limit(c);
  let raw: unknown;
  try {
    raw = JSON.parse(await c.req.text());
  } catch {
    throw new ApiError(400, "invalid_request", "Request body is not valid JSON");
  }
  const { baseRevision, data } = parseBrowserSyncBody(raw);
  const auth = await getAuth(c);
  const result = await putBrowserSync(auth.db, c.get("session").userId, baseRevision, data, auth.now());
  if (!result.ok) {
    return c.json({ error: { code: "conflict", message: "Revision mismatch: fetch the current data and retry" }, revision: result.currentRevision }, 409);
  }
  return c.json({ revision: result.revision, updatedAt: result.updatedAt.toISOString() });
});

browserSyncRoutes.delete("/browser-sync", requireSession, async (c) => {
  await limit(c);
  const auth = await getAuth(c);
  await deleteBrowserSync(auth.db, c.get("session").userId);
  return c.body(null, 204);
});
