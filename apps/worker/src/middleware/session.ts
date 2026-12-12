import { createMiddleware } from "hono/factory";
import { ROTATION_GRACE_MS, rotateSession, validateSession } from "@pm/auth";
import { getAuth } from "../auth/context.js";
import { clearSessionCookie, readSessionCookie, setSessionCookie } from "../auth/cookie.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";

/**
 * AU-11: the only way handlers learn who the caller is. Validates the cookie (revocation, idle and absolute expiry,
 * disabled users), slides the idle window, and performs the periodic token rotation. Every protected route lists it
 * explicitly; a test enumerates all routes and fails if an unprotected one is not on the public allowlist.
 */
export const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  const token = readSessionCookie(c);
  const auth = await getAuth(c);
  const unauthenticated = (): never => {
    if (token) clearSessionCookie(c);
    throw new ApiError(401, "unauthenticated", "Authentication required");
  };
  if (!token) return unauthenticated();
  const now = auth.now();
  let session = await validateSession(auth.db, token, now);
  if (!session) return unauthenticated();
  if (session.rotationDue) {
    const rotated = await rotateSession(auth.db, session, now, ROTATION_GRACE_MS);
    if (rotated) {
      session = rotated.session;
      setSessionCookie(c, rotated.token, session.absoluteExpiresAt);
    }
  }
  c.set("session", session);
  await next();
});
