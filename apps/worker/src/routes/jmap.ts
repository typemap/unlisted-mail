// JMAP gateway routes (API_MAIL.md "Mail"). Every route is behind requireSession; ownership of every mailboxId is
// enforced in the services (another user's mailbox behaves exactly like a missing one).
import { Hono, type Context } from "hono";
import {
  JMAP_CAPABILITIES,
  GATEWAY_LIMITS,
  MAX_UPLOAD_BYTES,
  createEventRelay,
  downloadBlob,
  executeJmap,
  isSessionLive,
  loadGatewayMailboxes,
  openEventSource,
  openOwnedAccount,
  sessionStateFor,
  uploadBlob,
} from "@pm/mail";
import { z } from "zod";
import { getAuth } from "../auth/context.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { getMail } from "../mail/context.js";
import { SESSION_LIMITS, acquireSlot, takeSessionRequest } from "../middleware/limits.js";
import { requireSession } from "../middleware/session.js";
import { parseUuid } from "./mail-admin.js";

export const JMAP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_MAILBOXES = 20;

export const jmapRoutes = new Hono<AppEnv>();

const problemJson = (c: Context<AppEnv>, status: number, body: Record<string, unknown>): Response =>
  c.body(JSON.stringify(body), status as 400, { "Content-Type": "application/problem+json" });

jmapRoutes.post("/jmap", requireSession, async (c) => {
  const rate = await takeSessionRequest(c, "jmap:req", SESSION_LIMITS.jmapPerMinute);
  if (!rate.allowed) {
    c.header("Retry-After", String(rate.retryAfterSeconds));
    return problemJson(c, 429, { type: "urn:ietf:params:jmap:error:limit", status: 429, detail: "Too many requests", code: "rate_limited", limit: "rateLimit" });
  }
  if (!/^application\/json(\s*;|$)/i.test(c.req.header("Content-Type") ?? "")) {
    return problemJson(c, 415, { type: "urn:ietf:params:jmap:error:notJSON", status: 415, detail: "Content-Type must be application/json", code: "not_json" });
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return problemJson(c, 400, { type: "urn:ietf:params:jmap:error:notJSON", status: 400, detail: "Request body is not valid JSON", code: "not_json" });
  }
  const result = await executeJmap(await getMail(c), c.get("session").userId, raw);
  if (!result.ok) {
    const { retryAfterSeconds, ...body } = result.problem;
    if (retryAfterSeconds !== undefined) c.header("Retry-After", String(retryAfterSeconds));
    return problemJson(c, result.problem.status, body);
  }
  return c.json(result.body);
});

jmapRoutes.get("/jmap/session", requireSession, async (c) => {
  const auth = await getAuth(c);
  const boxes = (await loadGatewayMailboxes(auth.db, c.get("session").userId)).sort((a, b) => a.address.localeCompare(b.address));
  const primary = boxes[0]?.id;
  const accountCapabilities = { [JMAP_CAPABILITIES.mail]: {}, [JMAP_CAPABILITIES.submission]: {} };
  return c.json({
    accounts: Object.fromEntries(boxes.map((b) => [b.id, { name: b.address, isPersonal: true, isReadOnly: false, accountCapabilities }])),
    primaryAccounts: primary ? { [JMAP_CAPABILITIES.mail]: primary, [JMAP_CAPABILITIES.submission]: primary } : {},
    capabilities: {
      [JMAP_CAPABILITIES.core]: {
        maxSizeUpload: MAX_UPLOAD_BYTES,
        maxConcurrentUpload: 4,
        maxSizeRequest: JMAP_BODY_BYTES,
        maxConcurrentRequests: 4,
        maxCallsInRequest: GATEWAY_LIMITS.maxMethodCalls,
        maxObjectsInGet: GATEWAY_LIMITS.maxQueryLimit,
        maxObjectsInSet: GATEWAY_LIMITS.maxSetObjects,
        collationAlgorithms: [],
      },
      [JMAP_CAPABILITIES.mail]: {},
      [JMAP_CAPABILITIES.submission]: {},
    },
    username: c.get("session").user.login,
    state: await sessionStateFor(boxes.map((b) => b.id)),
  });
});

jmapRoutes.post("/jmap/upload/:mailboxId", requireSession, async (c) => {
  const mailboxId = parseUuid(c.req.param("mailboxId"));
  // Ownership first: a stranger learns nothing about size limits either.
  const ctx = await getMail(c);
  const account = await openOwnedAccount(ctx, c.get("session").userId, mailboxId);
  const declared = c.req.header("Content-Length");
  if (declared !== undefined && !(Number(declared) <= MAX_UPLOAD_BYTES)) throw new ApiError(413, "payload_too_large", "Upload too large");
  const rate = await takeSessionRequest(c, "upload:req", SESSION_LIMITS.uploadPerMinute);
  if (!rate.allowed) throw new ApiError(429, "rate_limited", "Too many uploads. Try again later.", { "Retry-After": String(rate.retryAfterSeconds) });
  const release = acquireSlot("upload", c.get("session").id, SESSION_LIMITS.maxUploads);
  if (!release) throw new ApiError(429, "too_many_uploads", "Too many uploads at the same time", { "Retry-After": "2" });
  try {
    const body = await c.req.arrayBuffer();
    if (body.byteLength === 0) throw new ApiError(400, "invalid_request", "Empty upload");
    if (body.byteLength > MAX_UPLOAD_BYTES) throw new ApiError(413, "payload_too_large", "Upload too large");
    const { blobId, type, size } = await uploadBlob(ctx, account, body, c.req.header("Content-Type"));
    return c.json({ blobId, type, size }, 201);
  } finally {
    release();
  }
});

const nameParam = z.string().min(1).max(255);

jmapRoutes.get("/jmap/download/:mailboxId/:blobId/:name", requireSession, async (c) => {
  const mailboxId = parseUuid(c.req.param("mailboxId"));
  const name = nameParam.safeParse(c.req.param("name"));
  if (!name.success) throw new ApiError(400, "invalid_request", "Invalid file name");
  const ctx = await getMail(c);
  const account = await openOwnedAccount(ctx, c.get("session").userId, mailboxId);
  return downloadBlob(ctx, account, c.req.param("blobId"), name.data);
});

jmapRoutes.get("/jmap/events", requireSession, async (c) => {
  const session = c.get("session");
  const ctx = await getMail(c);
  const requested = c.req.queries("mailboxIds")?.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  let ids: string[];
  if (requested && requested.length > 0) {
    if (requested.length > MAX_EVENT_MAILBOXES) throw new ApiError(400, "invalid_request", "Too many mailboxes");
    ids = [...new Set(requested.map(parseUuid))];
  } else {
    ids = (await loadGatewayMailboxes(ctx.db, session.userId)).slice(0, MAX_EVENT_MAILBOXES).map((b) => b.id);
  }
  // Every id must be the caller's own, or the whole request is "not found".
  const accounts = await Promise.all(ids.map((id) => openOwnedAccount(ctx, session.userId, id)));
  const { sseHeartbeatMs } = c.get("mailDeps");
  const sessionId = session.id;
  const release = acquireSlot("stream", sessionId, SESSION_LIMITS.maxStreams);
  if (!release) throw new ApiError(429, "too_many_streams", "Too many open event streams", { "Retry-After": "5" });
  const stream = createEventRelay({
    onClose: release,
    heartbeatMs: sseHeartbeatMs,
    stillValid: () => isSessionLive(ctx.db, sessionId, ctx.now()),
    sources: accounts.map((a) => ({
      mailboxId: a.mailboxId,
      stalwartAccountId: a.stalwartAccountId,
      open: (signal: AbortSignal) => openEventSource(ctx, a, signal),
    })),
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
});
