import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
export const DEFAULT_APP_ORIGIN = "http://localhost:5173,http://127.0.0.1:5173";
export const CSRF_HEADER = "X-Requested-With";
export const CSRF_HEADER_VALUE = "private-mail";

/**
 * Unsafe methods need an allowed Origin AND the custom header. Complements SameSite=Strict cookies.
 * Lives in the worker (not packages/auth) because it depends on Hono and the Worker Env.
 */
export const csrf = createMiddleware<AppEnv>(async (c, next) => {
  if (UNSAFE.has(c.req.method)) {
    const allowed = (c.env?.APP_ORIGIN ?? DEFAULT_APP_ORIGIN)
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    const origin = c.req.header("Origin");
    if (!origin || !allowed.includes(origin)) {
      throw new ApiError(403, "csrf_origin", "Request origin not allowed");
    }
    if (c.req.header(CSRF_HEADER) !== CSRF_HEADER_VALUE) {
      throw new ApiError(403, "csrf_header", "Missing required request header");
    }
  }
  await next();
});
