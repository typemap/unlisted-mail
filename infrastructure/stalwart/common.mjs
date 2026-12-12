// Shared helpers for the local Stalwart infrastructure scripts (bootstrap.mjs, spike.mjs).
// Node >= 22, no dependencies. Never prints secret values.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createClient, basicAuth } from "./jmap-client.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const COMPOSE_FILE = path.join(ROOT, "infrastructure", "compose.yaml");
export const ENV_FILE = path.join(ROOT, ".dev.vars");
export const SECRETS_DIR = path.join(ROOT, "infrastructure", ".secrets");
export const ADMIN_ENV_FILE = path.join(SECRETS_DIR, "dev-admin.env");
export const GENERATED_DIR = path.join(ROOT, "infrastructure", "stalwart", ".generated");
export const CA_FILE = path.join(GENERATED_DIR, "mail.localhost.crt");

export const STALWART_URL = "https://127.0.0.1:18443";
export const ADMIN_USER = "admin@alpha.test";
export const PROVISIONER_NAME = "provisioner";
export const PROVISIONER_DOMAIN = "alpha.test";

export const DOMAINS = ["alpha.test", "beta.test", "dollz.test", "fedz.test", "egirls.test"];
export const TEST_MAILBOXES = [
  { name: "alice", domain: "alpha.test" },
  { name: "bob", domain: "beta.test" },
];

/** Hostname of the mail sink inside the compose network and its SMTP port. */
export const SINK = { host: "mailsink", port: 1025, routeName: "mailsink" };

/** JMAP mail methods a mailbox credential needs. No IMAP, POP3, DAV, Sieve, SearchSnippet (F-05). */
export const MAILBOX_PERMISSIONS = [
  "authenticate",
  "emailSend",
  "emailReceive",
  "jmapCoreEcho",
  ...["Get", "Changes", "Query", "QueryChanges", "Create", "Update", "Destroy"].map((m) => `jmapMailbox${m}`),
  "jmapThreadGet",
  "jmapThreadChanges",
  ...["Get", "Changes", "Query", "QueryChanges", "Create", "Update", "Destroy", "Import", "Parse"].map(
    (m) => `jmapEmail${m}`,
  ),
  ...["Get", "Changes", "Create", "Update", "Destroy"].map((m) => `jmapIdentity${m}`),
  ...["Get", "Changes", "Query", "QueryChanges", "Create", "Update", "Destroy"].map((m) => `jmapEmailSubmission${m}`),
  "jmapBlobGet",
  "jmapBlobUpload",
  "jmapBlobLookup",
  ...["Get", "Create", "Update", "Destroy"].map((m) => `jmapPushSubscription${m}`),
  ...["Get", "Changes", "Query", "QueryChanges"].map((m) => `jmapQuota${m}`),
  // Self-service at-rest key registration (Q-02): lets the mailbox register its own public key.
  ...["Get", "Create", "Update", "Destroy", "Query"].map((m) => `sysPublicKey${m}`),
  "sysAccountSettingsGet",
  "sysAccountSettingsUpdate",
];

/**
 * The mailbox ROLE: the permissions above plus the one-shot right to mint the mailbox's own API key.
 * Minted keys carry MAILBOX_PERMISSIONS only (no sysApiKey*), so a leaked key cannot mint another key.
 * The provisioning key must hold it too, because Stalwart refuses to assign a role containing permissions the caller lacks.
 */
export const MAILBOX_ROLE_PERMISSIONS = [...MAILBOX_PERMISSIONS, "sysApiKeyCreate"];

/**
 * The provisioning key. Stalwart refuses to let a caller grant permissions it does not hold,
 * so it must carry every mailbox permission. It deliberately has NO sysAccountUpdate and
 * NO sysAccountPassword permissions, and of the sysApiKey* family only sysApiKeyCreate (needed to assign the
 * mailbox role): it can create accounts but not alter existing ones.
 */
// Variant 2 (step 1 failed: "cannot grant what you don't hold" applies to pre-existing roles too), so the key holds
// sysApiKeyCreate. Tests prove it cannot mint keys for any other account.
export const PROVISIONER_PERMISSIONS = [
  ...MAILBOX_ROLE_PERMISSIONS,
  "sysDomainGet",
  "sysDomainCreate",
  "sysDomainQuery",
  "sysAccountGet",
  "sysAccountCreate",
  "sysAccountQuery",
];

export const ROLE_MARK_MAILBOX = "private-mail:mailbox";
export const ROLE_MARK_PROVISIONER = "private-mail:provisioner";

export const toFlagSet = (list) => Object.fromEntries([...new Set(list)].sort().map((p) => [p, true]));

// ---------------------------------------------------------------------------------------------
// Docker

let dockerBin;
export function dockerBinary() {
  if (dockerBin) return dockerBin;
  const candidates = [process.env.DOCKER_BIN, "docker", "C:/Program Files/Docker/Docker/resources/bin/docker.exe"].filter(
    Boolean,
  );
  for (const c of candidates) {
    const r = spawnSync(c, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return (dockerBin = c);
  }
  throw new Error("docker CLI not found (set DOCKER_BIN)");
}

/** Run `docker compose -f compose.yaml <args>`. `input` goes to stdin (never logged). */
export function compose(args, { input, allowFail = false } = {}) {
  const r = spawnSync(dockerBinary(), ["compose", "-f", COMPOSE_FILE, ...args], {
    input,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
  });
  const out = { status: r.status ?? 1, stdout: r.stdout ?? Buffer.alloc(0), stderr: r.stderr ?? Buffer.alloc(0) };
  if (out.status !== 0 && !allowFail) {
    throw new Error(`docker compose ${args[0]} failed (exit ${out.status}): ${out.stderr.toString("utf8").slice(-400)}`);
  }
  return out;
}

export function containerFileExists(file) {
  return compose(["exec", "-T", "stalwart", "test", "-f", file], { allowFail: true }).status === 0;
}

/** Docker network gateway: the source address Stalwart sees for requests arriving through published ports. */
export function networkGateway() {
  const r = spawnSync(dockerBinary(), ["network", "inspect", "private-mail-net", "--format", "{{range .IPAM.Config}}{{.Gateway}} {{end}}"], {
    encoding: "utf8",
  });
  const gw = (r.stdout ?? "").trim().split(/\s+/).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
  if (r.status !== 0 || !gw) throw new Error("cannot determine docker network gateway (is the stack up?)");
  return gw;
}

// ---------------------------------------------------------------------------------------------
// Container-internal transport (bootstrap only): reaches the plain-HTTP listener on 8080 inside
// the container with `docker compose exec curl`. Credentials and body travel over stdin
// (curl --config -), never on a command line.

const curlQuote = (s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;

export function execTransport() {
  return async (method, urlPath, { headers = {}, body } = {}) => {
    const cfg = [
      "silent",
      "show-error",
      `request = ${curlQuote(method)}`,
      `url = ${curlQuote(`http://127.0.0.1:8080${urlPath}`)}`,
      ...Object.entries(headers).map(([k, v]) => `header = ${curlQuote(`${k}: ${v}`)}`),
      ...(body !== undefined ? [`data-binary = ${curlQuote(body)}`] : []),
      `write-out = ${curlQuote("\n%{http_code}")}`,
    ].join("\n");
    const r = compose(["exec", "-T", "stalwart", "curl", "--config", "-"], { input: cfg, allowFail: true });
    if (r.status !== 0) throw new Error(`container curl failed: ${r.stderr.toString("utf8").slice(0, 200)}`);
    const text = r.stdout.toString("utf8");
    const nl = text.lastIndexOf("\n");
    return { status: Number(text.slice(nl + 1)), headers: {}, body: Buffer.from(text.slice(0, nl), "utf8") };
  };
}

export function execClient(user, password) {
  return createClient({ authorization: basicAuth(user, password), transport: execTransport() });
}

export function httpsClient(authorization) {
  return createClient({ baseUrl: STALWART_URL, ca: readFileSync(CA_FILE), authorization });
}

// ---------------------------------------------------------------------------------------------
// .dev.vars handling. Values are written, never printed.

export function readEnvFile(file = ENV_FILE) {
  if (!existsSync(file)) return new Map();
  const map = new Map();
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}

/**
 * Keys that must NEVER be in the Worker-visible .dev.vars: the Stalwart admin credential and
 * values only tests, drizzle-kit and the bootstrap use. They live in infrastructure/.secrets/dev-admin.env.
 */
export const ADMIN_KEYS = [
  "STALWART_ADMIN_PASSWORD",
  "STALWART_TEST_MAILBOX_PASSWORD",
  "STALWART_MAILBOX_ROLE_ID",
  "DATABASE_URL_DIRECT",
  // Id (not the secret) of the current provisioning key; lets `pnpm admin:key-audit` tell it from unexpected keys.
  "STALWART_PROVISIONING_API_KEY_ID",
];

export const isAdminKey = (key) => ADMIN_KEYS.includes(key);

/** Read a key from the file it belongs to (admin keys: dev-admin.env; others: .dev.vars). */
export function readKey(key) {
  return readEnvFile(isAdminKey(key) ? ADMIN_ENV_FILE : ENV_FILE).get(key);
}

/** Write each key to the file it belongs to. Values are never printed. */
export function writeKeys(updates) {
  const worker = {};
  const admin = {};
  for (const [k, v] of Object.entries(updates)) (isAdminKey(k) ? admin : worker)[k] = v;
  if (Object.keys(worker).length > 0) updateEnvFile(worker);
  if (Object.keys(admin).length > 0) updateEnvFile(admin, ADMIN_ENV_FILE);
}

/**
 * Move admin keys out of .dev.vars into dev-admin.env, then delete them from .dev.vars.
 * Existing dev-admin.env values win. Returns the NAMES moved (never values).
 */
export function migrateAdminKeys() {
  const src = readEnvFile(ENV_FILE);
  const present = ADMIN_KEYS.filter((k) => src.has(k));
  if (present.length === 0) return [];
  const dest = readEnvFile(ADMIN_ENV_FILE);
  const toWrite = {};
  for (const k of present) if (!dest.has(k) || dest.get(k) === "") toWrite[k] = src.get(k);
  if (Object.keys(toWrite).length > 0) updateEnvFile(toWrite, ADMIN_ENV_FILE);
  removeEnvKeys(present, ENV_FILE);
  return present;
}

/** Delete KEY=... lines for the given names, keeping every other line. */
export function removeEnvKeys(keys, file = ENV_FILE) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  const drop = new Set(keys);
  const next = lines.filter((line) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    return !(m && drop.has(m[1]));
  });
  writeFileSync(file, next.length > 0 ? next.join(eol) + eol : "", { mode: 0o600 });
}

/** Update or append KEY=VALUE lines, preserving every other line (comments, other keys) byte for byte. */
export function updateEnvFile(updates, file = ENV_FILE) {
  if (file === ADMIN_ENV_FILE) ensureSecretsDir();
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing === "" ? [] : existing.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const pending = new Map(Object.entries(updates));
  const next = lines.map((line) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m && pending.has(m[1])) {
      const v = pending.get(m[1]);
      pending.delete(m[1]);
      return `${m[1]}=${v}`;
    }
    return line;
  });
  for (const [k, v] of pending) next.push(`${k}=${v}`);
  writeFileSync(file, next.join(eol) + eol, { mode: 0o600 });
}

function ensureSecretsDir() {
  mkdirSync(SECRETS_DIR, { recursive: true });
  writeFileSync(path.join(SECRETS_DIR, ".gitignore"), "*\n!.gitignore\n");
}

export function ensureGeneratedDir() {
  mkdirSync(GENERATED_DIR, { recursive: true });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(label, fn, { timeoutMs = 60_000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

export function isoInDays(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
}
