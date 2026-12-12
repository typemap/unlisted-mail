// `pnpm admin:seed-local`: local dev stack only. Ensures the domain `alpha.test` (mapped in Neon, created in Stalwart if
// missing) and two mailboxes for the FIRST admin user, through the same service code the API uses. Idempotent.
// Options: --owner <login> seeds for that user instead; --domain <name> uses another .test domain (default alpha.test).
// Prints addresses and statuses only: never keys, passwords or connection strings.
import https from "node:https";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { asc, eq } from "drizzle-orm";
import { createKeyring } from "@pm/auth";
import { assertNotProduction, createDb, schema } from "@pm/database";
import {
  MailServiceError,
  StalwartAdminClient,
  createDomain,
  createMailbox,
  type FetchLike,
  type MailContext,
} from "../packages/mail/src/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CA_FILE = path.join(ROOT, "infrastructure", "stalwart", ".generated", "mail.localhost.crt");
const { values: args } = parseArgs({ options: { owner: { type: "string" }, domain: { type: "string" } } });
const DOMAIN = args.domain ?? "alpha.test";
if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.test$/.test(DOMAIN)) {
  console.error("[seed-local] --domain must be a .test domain");
  process.exit(1);
}
const LOCAL_PARTS = ["me", "work"] as const;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function fail(message: string): never {
  console.error(`[seed-local] ${message}`);
  process.exit(1);
}

function need(name: string): string {
  const value = process.env[name];
  if (!value) fail(`${name} is not set (run pnpm infra:bootstrap and check .dev.vars; names only, values are never printed)`);
  return value;
}

/** fetch over node:https that trusts exactly the pinned dev certificate. */
function pinnedFetch(ca: Buffer): FetchLike {
  return (input, init) =>
    new Promise((resolve, reject) => {
      const url = new URL(input);
      const req = https.request(
        {
          ca,
          host: url.hostname,
          port: url.port,
          path: url.pathname + url.search,
          method: init?.method ?? "GET",
          headers: Object.fromEntries(new Headers(init?.headers as ConstructorParameters<typeof Headers>[0])),
          timeout: 30_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0 })));
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      if (typeof init?.body === "string") req.write(init.body);
      req.end();
    });
}

async function main(): Promise<void> {
  const stalwartUrl = need("STALWART_URL");
  let host: string;
  try {
    host = new URL(stalwartUrl).hostname;
  } catch {
    return fail("STALWART_URL is not a valid URL");
  }
  if (!LOCAL_HOSTS.has(host)) fail("Refusing to seed: STALWART_URL is not the local dev stack (127.0.0.1 / localhost).");

  const databaseUrl = need("DATABASE_URL");
  assertNotProduction("seed", databaseUrl);
  const apiKey = need("STALWART_PROVISIONING_API_KEY");
  const wrapKey = need("CREDENTIAL_WRAP_KEY");
  const sessionSecret = need("SESSION_SECRET");

  const db = createDb(databaseUrl);
  const cols = { id: schema.users.id, login: schema.users.login };
  const [admin] = args.owner
    ? await db.select(cols).from(schema.users).where(eq(schema.users.login, args.owner.toLowerCase())).limit(1)
    : await db.select(cols).from(schema.users).orderBy(asc(schema.users.createdAt)).limit(1);
  if (!admin) fail(args.owner ? "No user with that login." : "No admin user exists yet. Run: pnpm admin:create");

  const fetchImpl = pinnedFetch(readFileSync(CA_FILE));
  const roleId = process.env["STALWART_MAILBOX_ROLE_ID"];
  const ctx: MailContext = {
    db,
    keyring: await createKeyring(wrapKey),
    sessionSecret,
    now: () => new Date(),
    admin: new StalwartAdminClient({ baseUrl: stalwartUrl, apiKey, fetch: fetchImpl, ...(roleId ? { mailboxRoleId: roleId } : {}) }),
    stalwartUrl,
    fetch: fetchImpl,
  };

  const { domain, created: domainCreated } = await createDomain(ctx, admin.id, DOMAIN);
  console.log(`[seed-local] domain ${domain.name}: ${domainCreated ? "created" : "already present"} (${domain.provisionStatus})`);

  let problems = 0;
  for (const localPart of LOCAL_PARTS) {
    const address = `${localPart}@${DOMAIN}`;
    try {
      const { mailbox, created } = await createMailbox(ctx, admin.id, { localPart, domainId: domain.id });
      console.log(`[seed-local] mailbox ${address}: ${created ? "created" : "already present"} (${mailbox.provisionStatus})`);
    } catch (e) {
      problems++;
      if (e instanceof MailServiceError) console.error(`[seed-local] mailbox ${address}: ${e.code}: ${e.message}`);
      else throw e;
    }
  }
  console.log(`[seed-local] owner: ${admin.login}`);
  if (problems > 0) process.exit(1);
}

main().catch((e: unknown) => {
  // Only the error name: messages from drivers can carry connection details.
  console.error(`[seed-local] failed: ${e instanceof Error ? e.name : "unknown error"}`);
  process.exit(1);
});
