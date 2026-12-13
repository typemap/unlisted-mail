import { Hono } from "hono";
import type { BlankSchema } from "hono/types";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { RateLimitUnavailableError } from "@pm/auth";
import type { AppEnv } from "./env.js";
import { ApiError } from "./errors.js";
import { MAX_UPLOAD_BYTES, MailServiceError, type FetchLike } from "@pm/mail";
import { csrf } from "./middleware/csrf.js";
import { securityHeaders } from "./middleware/security-headers.js";
import { authRoutes } from "./routes/auth.js";
import { BROWSER_SYNC_BODY_BYTES, browserSyncRoutes } from "./routes/browser-sync.js";
import { registerRoutes } from "./routes/register.js";
import { health } from "./routes/health.js";
import { JMAP_BODY_BYTES, jmapRoutes } from "./routes/jmap.js";
import { mailAdminRoutes } from "./routes/mail-admin.js";
import { sessionRoutes } from "./routes/sessions.js";

export const MAX_BODY_BYTES = 1024 * 1024;

export function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

const MAIL_ERRORS = {
  invalid_input: 400,
  not_found: 404,
  conflict: 409,
  domain_not_active: 409,
  needs_repair: 409,
  upstream_unavailable: 502,
  provision_failed: 502,
  key_unavailable: 502,
  quota_exceeded: 409,
} as const;

type ApiApp = Hono<AppEnv, BlankSchema, "/api/v1">;

export interface CreateAppOptions {
  /** Clock used for every auth decision. Tests inject a movable clock. */
  now?: () => Date;
  /** fetch for Stalwart (tests pin the dev certificate; the dev launcher trusts it for the real Worker). */
  stalwartFetch?: FetchLike;
  /** fetch for DNS-over-HTTPS lookups. */
  dohFetch?: FetchLike;
  /** SSE heartbeat interval in ms (session re-validation, F-11). */
  sseHeartbeatMs?: number;
}

/** Only these paths take larger bodies; everything else stays at MAX_BODY_BYTES. */
function bodyLimitFor(path: string): number {
  if (path.startsWith("/api/v1/jmap/upload/")) return MAX_UPLOAD_BYTES + 64 * 1024;
  if (path === "/api/v1/jmap") return JMAP_BODY_BYTES;
  if (path === "/api/v1/browser-sync") return BROWSER_SYNC_BODY_BYTES;
  return MAX_BODY_BYTES;
}

/**
 * `extra` mounts additional routes. Authentication is per route: a route is public unless it lists `requireSession` itself
 * (see middleware/session.ts); a test enumerates all routes and fails if a non-allowlisted one answers without a session.
 */
export function createApp(extra?: (app: ApiApp) => void, options: CreateAppOptions = {}) {
  const app = new Hono<AppEnv>().basePath("/api/v1");
  const clock = options.now ?? (() => new Date());

  app.use(async (c, next) => {
    c.set("clock", clock);
    c.set("mailDeps", { stalwartFetch: options.stalwartFetch, dohFetch: options.dohFetch, sseHeartbeatMs: options.sseHeartbeatMs ?? 25_000 });
    await next();
  });
  app.use(securityHeaders);
  app.use(csrf);
  app.use((c, next) =>
    bodyLimit({
      maxSize: bodyLimitFor(c.req.path),
      onError: (ctx) => ctx.json(errorBody("payload_too_large", "Request body too large"), 413),
    })(c, next),
  );

  app.route("/", health);
  app.route("/", authRoutes);
  app.route("/", registerRoutes);
  app.route("/", sessionRoutes);
  app.route("/", mailAdminRoutes);
  app.route("/", jmapRoutes);
  app.route("/", browserSyncRoutes);
  extra?.(app);

  app.notFound((c) => c.json(errorBody("not_found", "Not found"), 404));

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      for (const [name, value] of Object.entries(err.headers ?? {})) c.header(name, value);
      return c.json(errorBody(err.code, err.message), err.status);
    }
    if (err instanceof MailServiceError) {
      const mapped = MAIL_ERRORS[err.code];
      return c.json(errorBody(err.code, err.message), mapped);
    }
    if (err instanceof RateLimitUnavailableError) {
      // Fail closed (F-10): the counter store is down, so the request is denied.
      console.error("rate_limit_store_unavailable");
      return c.json(errorBody("service_unavailable", "Service temporarily unavailable"), 503);
    }
    if (err instanceof HTTPException) {
      return c.json(errorBody("http_error", "Request failed"), err.status as 400);
    }
    // Log only the error name: never message, stack, headers, cookies or bodies.
    console.error(`unhandled_error name=${err instanceof Error ? err.name : "unknown"}`);
    return c.json(errorBody("internal_error", "Internal server error"), 500);
  });
  return app;
}

export const app = createApp();
