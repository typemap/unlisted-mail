// Local admin CLI for mail operations the Worker may not do (its provisioning key is create-only by design):
//   pnpm admin:aliases-apply [--dry-run] [--retry-failed] [--domain <name>]...
//   pnpm admin:catch-all <domain> on|off [--yes]
//   pnpm admin:key-audit [--revoke-unexpected]
//   pnpm admin:repair-mailbox <address> [--force]
// Credentials come from infrastructure/.secrets/dev-admin.env (and the root .dev.vars for STALWART_URL and
// CREDENTIAL_WRAP_KEY), or from the single file given with --admin-env <path> (for example a production env file used
// through an SSH tunnel). Values are never printed.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createKeyring } from "@pm/auth";
import { createDb } from "@pm/database";
import { AdminStalwart, nodeHttpsFetch } from "./lib/stalwart-admin.js";
import { OpsError, applyAliases, auditKeys, reason, repairMailbox, setCatchAll, type OpsContext } from "./lib/mail-ops.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ADMIN_ENV = path.join(ROOT, "infrastructure", ".secrets", "dev-admin.env");
const DEV_VARS = path.join(ROOT, ".dev.vars");
const DEV_CA = path.join(ROOT, "infrastructure", "stalwart", ".generated", "mail.localhost.crt");
const DEV_URL = "https://127.0.0.1:18443";

const USAGE = `Usage:
  pnpm admin:aliases-apply [--dry-run] [--retry-failed] [--domain <name>]...
  pnpm admin:catch-all <domain> on|off [--yes]       (--yes is required for "on")
  pnpm admin:key-audit [--revoke-unexpected]
  pnpm admin:repair-mailbox <address> [--force]
Common options:
  --admin-env <path>   read credentials from this file only (default: infrastructure/.secrets/dev-admin.env + .dev.vars)
  --ca <path>          PEM certificate to trust (default: the pinned dev certificate for the local stack)
Variables: DATABASE_URL_DIRECT, STALWART_ADMIN_PASSWORD, STALWART_URL, CREDENTIAL_WRAP_KEY (repair only),
           optional STALWART_ADMIN_USER, STALWART_TLS_SERVERNAME, STALWART_PROVISIONING_API_KEY_ID, STALWART_PROVISIONER_NAME`;

class UsageError extends Error {}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new OpsError(`${name} is not set (names only; check the admin env file)`);
  return v;
}

function loadEnv(adminEnv: string | undefined): boolean {
  if (adminEnv) {
    const file = path.resolve(adminEnv);
    if (!existsSync(file)) throw new OpsError(`--admin-env file not found: ${file}`);
    process.loadEnvFile(file);
    return false;
  }
  for (const file of [DEFAULT_ADMIN_ENV, DEV_VARS]) if (existsSync(file)) process.loadEnvFile(file);
  return true;
}

const redact = (line: string): string => line.replace(/API_[A-Za-z0-9_-]{8,}/g, "[redacted]");

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      "dry-run": { type: "boolean", default: false },
      "retry-failed": { type: "boolean", default: false },
      domain: { type: "string", multiple: true },
      yes: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "revoke-unexpected": { type: "boolean", default: false },
      "admin-env": { type: "string" },
      ca: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const commands = ["aliases-apply", "catch-all", "key-audit", "repair-mailbox"];
  if (!command || !commands.includes(command)) throw new UsageError(USAGE);
  const arity = { "aliases-apply": 0, "catch-all": 2, "key-audit": 0, "repair-mailbox": 1 }[command] as number;
  if (positionals.length !== arity) throw new UsageError(USAGE);
  if (command === "catch-all" && positionals[1] !== "on" && positionals[1] !== "off") throw new UsageError(USAGE);
  if (command === "catch-all" && positionals[1] === "on" && !values.yes) {
    throw new OpsError("Turning the catch-all ON makes the domain accept mail for ANY address. Re-run with --yes to confirm.");
  }

  const isDev = loadEnv(values["admin-env"]);
  const databaseUrl = process.env["DATABASE_URL_DIRECT"] ?? need("DATABASE_URL");
  const baseUrl = process.env["STALWART_URL"] ?? (isDev ? DEV_URL : need("STALWART_URL"));
  if (!baseUrl.startsWith("https://")) throw new OpsError("STALWART_URL must be https:// (the admin credential is sent to it)");
  const caFile = values.ca ?? process.env["STALWART_CA_FILE"] ?? (isDev && existsSync(DEV_CA) ? DEV_CA : undefined);
  if (caFile && !existsSync(caFile)) throw new OpsError(`CA file not found: ${caFile}`);
  const servername = process.env["STALWART_TLS_SERVERNAME"];

  const stalwart = new AdminStalwart({
    baseUrl,
    user: process.env["STALWART_ADMIN_USER"] ?? "admin@alpha.test",
    password: need("STALWART_ADMIN_PASSWORD"),
    fetch: nodeHttpsFetch({ ...(caFile ? { ca: readFileSync(caFile) } : {}), ...(servername ? { servername } : {}) }),
  });
  const ctx: OpsContext = {
    db: createDb(databaseUrl),
    stalwart,
    ...(command === "repair-mailbox" ? { keyring: await createKeyring(need("CREDENTIAL_WRAP_KEY")) } : {}),
    log: (line) => console.log(redact(line)),
  };

  switch (command) {
    case "aliases-apply": {
      const r = await applyAliases(ctx, { dryRun: values["dry-run"], retryFailed: values["retry-failed"], ...(values.domain ? { onlyDomains: values.domain } : {}) });
      console.log(`Done${values["dry-run"] ? " (dry run)" : ""}: ${r.applied.length} applied, ${r.alreadyPresent.length} already present, ${r.keptDisabled.length} kept disabled, ${r.skipped.length} skipped, ${r.failed.length} failed.`);
      if (r.failed.length > 0) process.exitCode = 1;
      break;
    }
    case "catch-all":
      await setCatchAll(ctx, positionals[0] as string, positionals[1] as "on" | "off");
      break;
    case "key-audit": {
      const r = await auditKeys(ctx, {
        currentKeyId: process.env["STALWART_PROVISIONING_API_KEY_ID"],
        revokeUnexpected: values["revoke-unexpected"],
        ...(process.env["STALWART_PROVISIONER_NAME"] ? { provisionerName: process.env["STALWART_PROVISIONER_NAME"] } : {}),
      });
      if (r.unexpected.length > 0 && r.revoked.length === 0) process.exitCode = 3;
      break;
    }
    case "repair-mailbox":
      await repairMailbox(ctx, positionals[0] as string, { force: values.force });
      break;
  }
}

main().catch((e: unknown) => {
  if (e instanceof UsageError) {
    console.error(e.message);
    process.exit(2);
  }
  // Only operator-safe text: JMAP error types and our own messages; drivers can carry connection details.
  console.error(`Failed: ${reason(e)}`);
  process.exit(1);
});
