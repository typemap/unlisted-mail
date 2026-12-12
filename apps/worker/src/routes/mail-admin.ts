// Administration routes of API_MAIL.md: domains, DNS, mailboxes, aliases, reconcile. All behind requireSession + requireAdmin.
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import {
  createAlias,
  createDomain,
  createMailbox,
  findDomain,
  getDomainDns,
  getMailboxUsage,
  listAliases,
  listDomains,
  listMailboxes,
  reconcile,
  verifyDomain,
} from "@pm/mail";
import { getAuth } from "../auth/context.js";
import { parseJson } from "../auth/request.js";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";
import { getMail } from "../mail/context.js";
import { requireAdmin } from "../middleware/admin.js";
import { SESSION_LIMITS, takeSessionRequest } from "../middleware/limits.js";
import { requireSession } from "../middleware/session.js";

const uuid = z.uuid();
/** A malformed id is "not found": it never reaches the database. */
export function parseUuid(raw: string): string {
  const parsed = uuid.safeParse(raw);
  if (!parsed.success) throw new ApiError(404, "not_found", "Not found");
  return parsed.data;
}

const domainBody = z.object({ name: z.string().min(1).max(253) }).strict();
const mailboxBody = z
  .object({
    localPart: z.string().min(1).max(64),
    domainId: z.uuid(),
    displayName: z.string().min(1).max(100).optional(),
    quotaBytes: z.number().int().positive().optional(),
  })
  .strict();
const aliasBody = z.object({ localPart: z.string().min(1).max(64), domainId: z.uuid(), mailboxId: z.uuid() }).strict();

/** Per-session cap on the admin POST routes (each can create Stalwart objects or call DoH). Fails closed if the store is down. */
const adminPostLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const rate = await takeSessionRequest(c, "admin:req", SESSION_LIMITS.adminPostPerMinute);
  if (!rate.allowed) throw new ApiError(429, "rate_limited", "Too many requests. Try again later.", { "Retry-After": String(rate.retryAfterSeconds) });
  await next();
};

export const mailAdminRoutes = new Hono<AppEnv>();
mailAdminRoutes.get("/domains", requireSession, requireAdmin, async (c) => {
  const auth = await getAuth(c);
  return c.json(await listDomains(auth.db));
});

mailAdminRoutes.post("/domains", requireSession, requireAdmin, adminPostLimit, async (c) => {
  const { name } = await parseJson(c, domainBody);
  const ctx = await getMail(c);
  const { domain, created } = await createDomain(ctx, c.get("session").userId, name);
  return c.json(domain, created ? 201 : 200);
});

// Registered before `/domains/:id/...` so the literal path wins.
mailAdminRoutes.post("/domains/reconcile", requireSession, requireAdmin, adminPostLimit, async (c) => {
  return c.json(await reconcile(await getMail(c)));
});

mailAdminRoutes.get("/domains/:id/dns", requireSession, requireAdmin, async (c) => {
  const ctx = await getMail(c);
  const domain = await findDomain(ctx.db, parseUuid(c.req.param("id")));
  if (!domain) throw new ApiError(404, "not_found", "Not found");
  return c.json(await getDomainDns(ctx, domain));
});

mailAdminRoutes.post("/domains/:id/verify", requireSession, requireAdmin, adminPostLimit, async (c) => {
  const ctx = await getMail(c);
  const domain = await findDomain(ctx.db, parseUuid(c.req.param("id")));
  if (!domain) throw new ApiError(404, "not_found", "Not found");
  const { dohFetch } = c.get("mailDeps");
  const doh = dohFetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  return c.json(await verifyDomain(ctx, domain, doh));
});

mailAdminRoutes.get("/mailboxes", requireSession, requireAdmin, async (c) => {
  const ctx = await getMail(c);
  return c.json(await listMailboxes(ctx, c.get("session").userId));
});

mailAdminRoutes.post("/mailboxes", requireSession, requireAdmin, adminPostLimit, async (c) => {
  const body = await parseJson(c, mailboxBody);
  const ctx = await getMail(c);
  const { mailbox, created } = await createMailbox(ctx, c.get("session").userId, body);
  return c.json(mailbox, created ? 201 : 200);
});

mailAdminRoutes.get("/mailboxes/:id/usage", requireSession, requireAdmin, async (c) => {
  const ctx = await getMail(c);
  return c.json(await getMailboxUsage(ctx, c.get("session").userId, parseUuid(c.req.param("id"))));
});

mailAdminRoutes.get("/aliases", requireSession, requireAdmin, async (c) => {
  const auth = await getAuth(c);
  return c.json(await listAliases(auth.db, c.get("session").userId));
});

mailAdminRoutes.post("/aliases", requireSession, requireAdmin, adminPostLimit, async (c) => {
  const body = await parseJson(c, aliasBody);
  const ctx = await getMail(c);
  const { alias, created } = await createAlias(ctx, c.get("session").userId, body);
  return c.json(alias, created ? 201 : 200);
});
