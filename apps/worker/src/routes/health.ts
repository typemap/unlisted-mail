import { Hono } from "hono";
import { createDb, pingDb } from "@pm/database";
import type { AppEnv } from "../env.js";
import { requireAdmin } from "../middleware/admin.js";
import { withGatewayHeader } from "../mail/gateway-fetch.js";
import { requireSession } from "../middleware/session.js";

export const VERSION = "0.0.0";
type Check = "ok" | "down" | "unconfigured";

async function checkDatabase(url: string | undefined): Promise<Check> {
  if (!url) return "unconfigured";
  // Errors collapse into "down": they can embed connection details.
  try {
    const ping = pingDb(createDb(url));
    ping.catch(() => undefined); // no unhandled rejection if the timeout wins
    let cancel = (): void => undefined;
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 2000);
      cancel = () => clearTimeout(timer);
    });
    try {
      await Promise.race([ping, timeout]);
    } finally {
      cancel();
    }
    return "ok";
  } catch {
    return "down";
  }
}

async function checkStalwart(url: string | undefined, gatewaySecret: string | undefined): Promise<Check> {
  if (!url) return "unconfigured";
  try {
    const doFetch = withGatewayHeader(undefined, gatewaySecret) ?? ((input: string, init?: RequestInit) => fetch(input, init));
    const res = await doFetch(new URL("/healthz/live", url).toString(), {
      signal: AbortSignal.timeout(2000),
      redirect: "manual",
    });
    return res.ok ? "ok" : "down";
  } catch {
    return "down";
  }
}

/**
 * Public liveness: static, no database and no Stalwart call, no version: nothing to amplify or learn.
 * The detailed check needs an administrator session.
 */
export const health = new Hono<AppEnv>()
  .get("/health", (c) => c.json({ status: "ok" }))
  .get("/health/details", requireSession, requireAdmin, async (c) => {
    const checks = {
      database: await checkDatabase(c.env.DATABASE_URL),
      stalwart: await checkStalwart(c.env.STALWART_URL, c.env.STALWART_GATEWAY_SECRET),
    };
    const down = Object.values(checks).includes("down");
    return c.json({ status: down ? "down" : "ok", version: VERSION, checks }, down ? 503 : 200);
  });
