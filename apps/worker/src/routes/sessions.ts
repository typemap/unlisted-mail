import { Hono } from "hono";
import { z } from "zod";
import { deleteDevice, listDevices, listSessions, recordSecurityEvent, revokeSession } from "@pm/auth";
import { clearSessionCookie } from "../auth/cookie.js";
import { getAuth } from "../auth/context.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { requireSession } from "../middleware/session.js";

const idParam = z.uuid();

function parseId(raw: string): string {
  const parsed = idParam.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid id");
  return parsed.data;
}

export const sessionRoutes = new Hono<AppEnv>();

sessionRoutes.get("/sessions", requireSession, async (c) => {
  const auth = await getAuth(c);
  const current = c.get("session");
  const rows = await listSessions(auth.db, current.userId, auth.now());
  return c.json({
    sessions: rows.map((s) => ({
      id: s.id,
      deviceId: s.deviceId,
      deviceLabel: s.deviceLabel,
      createdAt: s.createdAt.toISOString(),
      lastSeenAt: s.lastSeenAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      current: s.id === current.id,
    })),
  });
});

sessionRoutes.delete("/sessions/:id", requireSession, async (c) => {
  const id = parseId(c.req.param("id"));
  const auth = await getAuth(c);
  const current = c.get("session");
  // Scoped by user in the query: another user's session behaves exactly like a missing one.
  if (!(await revokeSession(auth.db, current.userId, id, auth.now()))) throw new ApiError(404, "not_found", "Not found");
  await recordSecurityEvent(auth.db, "session_revoked", current.userId);
  if (id === current.id) clearSessionCookie(c);
  return c.body(null, 204);
});

sessionRoutes.get("/devices", requireSession, async (c) => {
  const auth = await getAuth(c);
  const current = c.get("session");
  const rows = await listDevices(auth.db, current.userId, auth.now());
  return c.json({
    devices: rows.map((d) => ({
      id: d.id,
      label: d.label,
      userAgentFamily: d.userAgentFamily,
      lastSeenDay: d.lastSeenDay,
      createdAt: d.createdAt.toISOString(),
      activeSessions: d.activeSessions,
      current: d.id === current.deviceId,
    })),
  });
});

sessionRoutes.delete("/devices/:id", requireSession, async (c) => {
  const id = parseId(c.req.param("id"));
  const auth = await getAuth(c);
  const current = c.get("session");
  if (!(await deleteDevice(auth.db, current.userId, id))) throw new ApiError(404, "not_found", "Not found");
  await recordSecurityEvent(auth.db, "device_revoked", current.userId);
  if (id === current.deviceId) clearSessionCookie(c);
  return c.body(null, 204);
});
