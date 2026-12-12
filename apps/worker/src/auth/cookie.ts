import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { AppEnv } from "../env.js";

/** `__Host-` prefix: browsers only accept it with Secure, Path=/ and no Domain (AU-06). */
export const SESSION_COOKIE = "__Host-pm_session";

export function readSessionCookie(c: Context<AppEnv>): string | undefined {
  return getCookie(c, SESSION_COOKIE) || undefined;
}

const ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Strict";

export function setSessionCookie(c: Context<AppEnv>, token: string, absoluteExpiresAt: Date): void {
  const maxAge = Math.max(0, Math.floor((absoluteExpiresAt.getTime() - c.get("clock")().getTime()) / 1000));
  c.header("Set-Cookie", `${SESSION_COOKIE}=${token}; ${ATTRIBUTES}; Max-Age=${maxAge}`, { append: true });
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  c.header("Set-Cookie", `${SESSION_COOKIE}=; ${ATTRIBUTES}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`, { append: true });
}
