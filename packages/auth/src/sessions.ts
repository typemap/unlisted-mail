// Server-side sessions (docs/SECURITY.md AU-06/07/08).
//  - token: 256 random bits to the client; only SHA-256(token) is stored;
//  - idle 12 h (sliding, bumped at most once a minute) and absolute 7 d (never extended), both checked on every request;
//  - rotation = a NEW row (new token) that inherits created_at / absolute expiry / device. The old row is retired by
//    setting revoked_at to now + grace (periodic rotation: a short grace lets parallel in-flight requests that still
//    carry the old cookie succeed) or to now (login / privilege change: old token dies at once);
//  - `created_at` is therefore the original login time (used for "recent authentication"), `rotated_at` the time the
//    current token was issued.
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { schema, type Db } from "@pm/database";
import { generateSessionToken, hashSessionToken } from "./tokens.js";

const { sessions, devices, users } = schema;

export const IDLE_TIMEOUT_MS = 12 * 3_600_000;
export const ABSOLUTE_TIMEOUT_MS = 7 * 86_400_000;
export const TOUCH_INTERVAL_MS = 60_000;
export const ROTATE_INTERVAL_MS = 3_600_000;
export const ROTATION_GRACE_MS = 30_000;
export const RECENT_AUTH_MS = 15 * 60_000;

export interface SessionUser {
  id: string;
  login: string;
  role: "admin" | "user";
}

export interface SessionDevice {
  id: string;
  label: string;
  userAgentFamily: string | null;
  lastSeenDay: string | null;
}

export interface ActiveSession {
  id: string;
  userId: string;
  deviceId: string | null;
  /** Original login time (inherited through rotations). */
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  /** When the current token was issued by a rotation (null: issued by the login itself). */
  rotatedAt: Date | null;
  user: SessionUser;
  device: SessionDevice | null;
  /** True when the periodic rotation interval has elapsed. */
  rotationDue: boolean;
}

export const expiresAtOf = (s: Pick<ActiveSession, "idleExpiresAt" | "absoluteExpiresAt">): Date =>
  s.idleExpiresAt < s.absoluteExpiresAt ? s.idleExpiresAt : s.absoluteExpiresAt;

const utcDate = (d: Date): string => d.toISOString().slice(0, 10);
const addMs = (d: Date, ms: number): Date => new Date(d.getTime() + ms);
const minDate = (a: Date, b: Date): Date => (a < b ? a : b);

export async function createDevice(
  db: Db,
  input: { userId: string; label: string; userAgentFamily: string | null; now: Date },
): Promise<string> {
  const [row] = await db
    .insert(devices)
    .values({ userId: input.userId, label: input.label, userAgentFamily: input.userAgentFamily, lastSeenDay: utcDate(input.now) })
    .returning({ id: devices.id });
  if (!row) throw new Error("device insert returned no row");
  return row.id;
}

/** Issues a brand-new session (fresh absolute window). Returns the raw token, which exists only in this return value. */
export async function createSession(
  db: Db,
  input: { userId: string; deviceId: string | null; now: Date },
): Promise<{ token: string; sessionId: string; absoluteExpiresAt: Date; idleExpiresAt: Date }> {
  const token = generateSessionToken();
  const tokenHash = await hashSessionToken(token);
  if (!tokenHash) throw new Error("generated token failed validation");
  const absoluteExpiresAt = addMs(input.now, ABSOLUTE_TIMEOUT_MS);
  const idleExpiresAt = minDate(addMs(input.now, IDLE_TIMEOUT_MS), absoluteExpiresAt);
  const [row] = await db
    .insert(sessions)
    .values({
      userId: input.userId,
      deviceId: input.deviceId,
      tokenHash,
      createdAt: input.now,
      lastSeenAt: input.now,
      idleExpiresAt,
      absoluteExpiresAt,
    })
    .returning({ id: sessions.id });
  if (!row) throw new Error("session insert returned no row");
  return { token, sessionId: row.id, absoluteExpiresAt, idleExpiresAt };
}

/**
 * Looks the token up and enforces revocation, idle expiry, absolute expiry and disabled users.
 * Slides the idle window (at most once per TOUCH_INTERVAL) and updates the device's day-granular last-seen.
 * Returns null for every failure (callers must not distinguish them to the client).
 */
export async function validateSession(db: Db, token: string, now: Date): Promise<ActiveSession | null> {
  const tokenHash = await hashSessionToken(token);
  if (!tokenHash) return null;
  const [row] = await db
    .select({ s: sessions, u: users, d: devices })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(devices, eq(devices.id, sessions.deviceId))
    .where(eq(sessions.tokenHash, tokenHash))
    .limit(1);
  if (!row) return null;
  const { s, u, d } = row;
  const superseded = s.revokedAt !== null;
  if (s.revokedAt !== null && s.revokedAt.getTime() <= now.getTime()) return null;
  if (s.idleExpiresAt.getTime() <= now.getTime() || s.absoluteExpiresAt.getTime() <= now.getTime()) return null;
  if (u.disabledAt !== null) return null;

  let { lastSeenAt, idleExpiresAt } = s;
  if (!superseded && now.getTime() - s.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
    lastSeenAt = now;
    idleExpiresAt = minDate(addMs(now, IDLE_TIMEOUT_MS), s.absoluteExpiresAt);
    await db
      .update(sessions)
      .set({ lastSeenAt, idleExpiresAt })
      .where(and(eq(sessions.id, s.id), isNull(sessions.revokedAt)));
  }
  if (d && d.lastSeenDay !== utcDate(now)) {
    await db.update(devices).set({ lastSeenDay: utcDate(now) }).where(eq(devices.id, d.id));
  }
  const issuedAt = s.rotatedAt ?? s.createdAt;
  return {
    id: s.id,
    userId: s.userId,
    deviceId: s.deviceId,
    createdAt: s.createdAt,
    lastSeenAt,
    idleExpiresAt,
    absoluteExpiresAt: s.absoluteExpiresAt,
    rotatedAt: s.rotatedAt,
    user: { id: u.id, login: u.login, role: u.role },
    device: d ? { id: d.id, label: d.label, userAgentFamily: d.userAgentFamily, lastSeenDay: d.lastSeenDay } : null,
    rotationDue: !superseded && now.getTime() - issuedAt.getTime() >= ROTATE_INTERVAL_MS,
  };
}

/**
 * Replaces the session's token. Atomically claims the old row (UPDATE ... WHERE revoked_at IS NULL), so of several
 * concurrent callers exactly one rotates; the others get null and keep using the cookie they have.
 * graceMs = 0 kills the old token immediately (login, privilege change).
 */
export async function rotateSession(
  db: Db,
  session: ActiveSession,
  now: Date,
  graceMs: number,
): Promise<{ token: string; session: ActiveSession } | null> {
  const claimed = await db
    .update(sessions)
    .set({ revokedAt: addMs(now, graceMs) })
    .where(and(eq(sessions.id, session.id), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  if (claimed.length === 0) return null;

  const token = generateSessionToken();
  const tokenHash = await hashSessionToken(token);
  if (!tokenHash) throw new Error("generated token failed validation");
  const idleExpiresAt = minDate(addMs(now, IDLE_TIMEOUT_MS), session.absoluteExpiresAt);
  try {
    const [row] = await db
      .insert(sessions)
      .values({
        userId: session.userId,
        deviceId: session.deviceId,
        tokenHash,
        createdAt: session.createdAt,
        lastSeenAt: now,
        idleExpiresAt,
        absoluteExpiresAt: session.absoluteExpiresAt,
        rotatedAt: now,
      })
      .returning({ id: sessions.id });
    if (!row) throw new Error("session insert returned no row");
    return { token, session: { ...session, id: row.id, lastSeenAt: now, idleExpiresAt, rotatedAt: now, rotationDue: false } };
  } catch (e) {
    // Do not leave the user without a session if the insert failed: undo the claim, then surface the error.
    await db.update(sessions).set({ revokedAt: null }).where(eq(sessions.id, session.id));
    throw e;
  }
}

/** Revokes one session of one user. False when it does not exist, is not theirs, or is already revoked. */
export async function revokeSession(db: Db, userId: string, sessionId: string, now: Date): Promise<boolean> {
  const rows = await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  return rows.length > 0;
}

export async function revokeSessionByToken(db: Db, token: string, now: Date): Promise<void> {
  const tokenHash = await hashSessionToken(token);
  if (!tokenHash) return;
  await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt)));
}

export async function revokeAllSessions(db: Db, userId: string, now: Date): Promise<void> {
  await db.update(sessions).set({ revokedAt: now }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
}

export interface SessionSummary {
  id: string;
  deviceId: string | null;
  deviceLabel: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
}

const activeSession = (userId: string, now: Date) =>
  and(
    eq(sessions.userId, userId),
    isNull(sessions.revokedAt),
    gt(sessions.idleExpiresAt, now),
    gt(sessions.absoluteExpiresAt, now),
  );

export async function listSessions(db: Db, userId: string, now: Date): Promise<SessionSummary[]> {
  const rows = await db
    .select({ s: sessions, label: devices.label })
    .from(sessions)
    .leftJoin(devices, eq(devices.id, sessions.deviceId))
    .where(activeSession(userId, now))
    .orderBy(sql`${sessions.lastSeenAt} desc`);
  return rows.map(({ s, label }) => ({
    id: s.id,
    deviceId: s.deviceId,
    deviceLabel: label,
    createdAt: s.createdAt,
    lastSeenAt: s.lastSeenAt,
    expiresAt: expiresAtOf(s),
  }));
}

export interface DeviceSummary {
  id: string;
  label: string;
  userAgentFamily: string | null;
  lastSeenDay: string | null;
  createdAt: Date;
  activeSessions: number;
}

/** Devices with at least one active session. */
export async function listDevices(db: Db, userId: string, now: Date): Promise<DeviceSummary[]> {
  const rows = await db
    .select({ d: devices, n: sql<number>`count(${sessions.id})::int` })
    .from(devices)
    .innerJoin(sessions, and(eq(sessions.deviceId, devices.id), isNull(sessions.revokedAt), gt(sessions.idleExpiresAt, now), gt(sessions.absoluteExpiresAt, now)))
    .where(eq(devices.userId, userId))
    .groupBy(devices.id)
    .orderBy(sql`${devices.lastSeenDay} desc nulls last`);
  return rows.map(({ d, n }) => ({
    id: d.id,
    label: d.label,
    userAgentFamily: d.userAgentFamily,
    lastSeenDay: d.lastSeenDay,
    createdAt: d.createdAt,
    activeSessions: n,
  }));
}

/** Deletes a device of this user; its sessions go with it (ON DELETE CASCADE), so they stop working at once. */
export async function deleteDevice(db: Db, userId: string, deviceId: string): Promise<boolean> {
  const rows = await db
    .delete(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.userId, userId)))
    .returning({ id: devices.id });
  return rows.length > 0;
}

/** Removes sessions that have been dead for more than a day, then devices left without sessions. Best effort housekeeping. */
export async function purgeDeadSessions(db: Db, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - 86_400_000);
  await db.delete(sessions).where(
    sql`(${sessions.absoluteExpiresAt} < ${cutoff.toISOString()}::timestamptz)
     OR (${sessions.idleExpiresAt} < ${cutoff.toISOString()}::timestamptz)
     OR (${sessions.revokedAt} IS NOT NULL AND ${sessions.revokedAt} < ${cutoff.toISOString()}::timestamptz)`,
  );
  await db.delete(devices).where(sql`NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.device_id = devices.id) AND ${devices.createdAt} < ${cutoff.toISOString()}::timestamptz`);
}
