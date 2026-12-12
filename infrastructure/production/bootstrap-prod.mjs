#!/usr/bin/env node
// Idempotent production bootstrap of Stalwart on the VPS. Safe to re-run; a second run changes nothing.
// Normally started by `run-bootstrap.sh` (same folder), which runs it in a node container with host networking,
// restarts Stalwart when this script exits with code 10 and then runs it again.
//
// What it does, in order:
//   1. first run only: completes the Stalwart setup wizard (hostname + server domain, no wizard ACME). The one-time
//      temporary administrator password is read from a root-only file written by run-bootstrap.sh; the generated admin
//      password goes to $SECRETS_DIR/admin.env (0600) before anything else and is never printed;
//   2. submission listener on 587 (STARTTLS, auth required);
//   3. ACME (Let's Encrypt, ACME_CHALLENGE: TLS-ALPN-01 on 443 by default, HTTP-01 on 80 behind Caddy) for the server hostname through a Domain object named like the hostname;
//   4. outbound: asserts the default strategy (local domains local, everything else MX) and fixes it if it was changed;
//   4b. data-store backup target (consistent Stalwart backup, used by backup.sh);
//   5. roles, provisioning account (no password) and the scoped provisioning API key (allowedIps empty, see README);
//   6. through the provisioning key: the mail domains (DKIM automatic, DNS manual, no catch-all);
//   7. prints a summary (names and counts only, no secrets).
//
// No user mailbox is created here (the operator chooses the address). Differences from the local dev bootstrap: real MX
// delivery (no Mailpit, no route removal), no .test domains, no test mailboxes, publicly trusted TLS.
//
// Exit codes: 0 done, 10 "restart Stalwart and run me again", anything else failure.
import http from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createClient, basicAuth } from "../stalwart/jmap-client.mjs";
import {
  MAILBOX_ROLE_PERMISSIONS,
  PROVISIONER_NAME,
  PROVISIONER_PERMISSIONS,
  ROLE_MARK_MAILBOX,
  ROLE_MARK_PROVISIONER,
  isoInDays,
  toFlagSet,
  waitFor,
} from "../stalwart/common.mjs";

const MGMT_ACCOUNT_CAP = "urn:stalwart:jmap";

// ---- configuration (environment, all optional) --------------------------------------------------------------
const HOSTNAME = process.env.MAIL_HOSTNAME ?? "mx.example.net";
/** Mail domains served for users. Comma separated. */
const MAIL_DOMAINS = (process.env.MAIL_DOMAINS ?? "unlistd.xyz").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const ACME_DIRECTORY = process.env.ACME_DIRECTORY ?? "https://acme-v02.api.letsencrypt.org/directory";
const ACME_CONTACT = process.env.ACME_CONTACT ?? "postmaster@unlistd.xyz";
/** TlsAlpn01 (Stalwart serves 443, the original layout) or Http01 (Caddy owns 443 and forwards only the challenge path on 80). */
/** Unset: new providers get TlsAlpn01 and an existing provider is left as it is (a plain re-run never flips a live setup back). */
const ACME_CHALLENGE = process.env.ACME_CHALLENGE || undefined;
if (ACME_CHALLENGE !== undefined && ACME_CHALLENGE !== "TlsAlpn01" && ACME_CHALLENGE !== "Http01") throw new Error("ACME_CHALLENGE must be TlsAlpn01 or Http01");
const SECRETS_DIR = process.env.SECRETS_DIR ?? "/secrets";
/** Management endpoint: loopback only, plain HTTP, reached through the 127.0.0.1:8080 mapping (never published). */
const MGMT_HOST = process.env.MGMT_HOST ?? "127.0.0.1";
const MGMT_PORT = Number(process.env.MGMT_PORT ?? 8080);
const ACME_MARK = "private-mail:acme";
const KEY_LIFETIME_DAYS = 30;
const KEY_RENEW_BEFORE_DAYS = 7;
const EXIT_RESTART = 10;

const ADMIN_ENV = path.join(SECRETS_DIR, "admin.env");
const WORKER_ENV = path.join(SECRETS_DIR, "worker.env");
const WIZARD_PW_FILE = path.join(SECRETS_DIR, ".wizard-pw");

let changes = 0;
let restartNeeded = false;
const log = (msg) => console.log(`[bootstrap-prod] ${msg}`);
const changed = (msg) => {
  changes += 1;
  log(`+ ${msg}`);
};

// ---- env files (values are written, never printed) ------------------------------------------------------------
function readEnv(file) {
  const map = new Map();
  if (!existsSync(file)) return map;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}
function writeEnv(file, updates) {
  mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
  const cur = readEnv(file);
  for (const [k, v] of Object.entries(updates)) cur.set(k, v);
  writeFileSync(file, [...cur].map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

// ---- transport -------------------------------------------------------------------------------------------------
function httpTransport() {
  return (method, urlPath, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: MGMT_HOST, port: MGMT_PORT, method, path: urlPath, headers, timeout: 30_000 },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("request timeout")));
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
}
const client = (authorization) => createClient({ authorization, transport: httpTransport() });

const sameKeys = (flags, list) =>
  Object.keys(flags ?? {}).sort().join(",") === [...new Set(list)].sort().join(",");

async function mgmtAccountId(c) {
  return (await c.session()).primaryAccounts[MGMT_ACCOUNT_CAP];
}

// ---- 1. wizard -------------------------------------------------------------------------------------------------
async function adminClientOrWizard() {
  const env = readEnv(ADMIN_ENV);
  const password = env.get("STALWART_ADMIN_PASSWORD");
  const user = env.get("STALWART_ADMIN_USER");
  if (password && user) {
    const c = client(basicAuth(user, password));
    await waitFor("management listener", async () => (await c.request("GET", "/healthz/live")).status === 200, { timeoutMs: 90_000 });
    try {
      await c.session();
      return c;
    } catch {
      throw new Error(
        "stored admin credential is rejected by Stalwart. Production data is never reset by this script: " +
          "recover with the admin CLI/recovery procedure in infrastructure/production/README.md",
      );
    }
  }

  if (!existsSync(WIZARD_PW_FILE)) {
    throw new Error("Stalwart is unconfigured but no temporary wizard password file was provided (run via run-bootstrap.sh)");
  }
  log("server is unconfigured: running the setup wizard");
  const tempPw = readFileSync(WIZARD_PW_FILE, "utf8").trim();
  const wizard = client(basicAuth("admin", tempPw));
  const accountId = await mgmtAccountId(wizard);
  const res = await wizard.call("x:Bootstrap/set", {
    accountId,
    update: {
      singleton: {
        defaultHostname: HOSTNAME,
        // The server's own domain is the hostname's domain, so that system accounts (admin, provisioner) stay out of
        // the user namespace and no unrelated domain (example.net, whose mail lives elsewhere) becomes a local domain.
        defaultDomain: HOSTNAME,
        requestTlsCertificate: false, // configured explicitly below (step 3)
        generateDkimKeys: false,
        tracer: { "@type": "Stdout", level: "info", ansi: false, enable: true },
      },
    },
  });
  const secret = res.updated?.singleton?.secret;
  const username = res.updated?.singleton?.username;
  if (typeof secret !== "string" || secret.length < 8 || typeof username !== "string") {
    throw new Error("wizard did not return the administrator credential");
  }
  // Shown exactly once: persist before doing anything else.
  writeEnv(ADMIN_ENV, { STALWART_ADMIN_USER: username, STALWART_ADMIN_PASSWORD: secret });
  try {
    unlinkSync(WIZARD_PW_FILE);
  } catch {
    /* removed by the wrapper as well */
  }
  changed(`setup wizard completed; administrator credential saved to ${ADMIN_ENV} (mode 0600)`);
  restartNeeded = true;
  throw new RestartRequested();
}

class RestartRequested extends Error {}

// ---- 2. submission listener --------------------------------------------------------------------------------------
async function ensureListeners(admin, accountId) {
  const listeners = (await admin.call("x:NetworkListener/get", { accountId, ids: null })).list;
  if (!listeners.some((l) => l.name === "submission")) {
    const r = await admin.call("x:NetworkListener/set", {
      accountId,
      create: { l: { name: "submission", bind: { "[::]:587": true }, protocol: "smtp", useTls: true, implicitTls: false } },
    });
    if (!r.created?.l) throw new Error("submission listener rejected");
    changed("created submission listener on 587 (STARTTLS, authentication required)");
    restartNeeded = true;
  }
}

// ---- 3. ACME for the hostname ----------------------------------------------------------------------------------
async function ensureAcme(admin, accountId) {
  let providers = (await admin.call("x:AcmeProvider/get", { accountId, ids: null })).list;
  let provider = providers.find((p) => p.description === ACME_MARK);
  if (!provider) {
    const r = await admin.call("x:AcmeProvider/set", {
      accountId,
      create: {
        a: {
          description: ACME_MARK,
          directory: ACME_DIRECTORY,
          challengeType: ACME_CHALLENGE ?? "TlsAlpn01",
          contact: { [ACME_CONTACT]: true },
          renewBefore: "R23",
        },
      },
    });
    if (!r.created?.a) throw new Error(`ACME provider rejected: ${JSON.stringify(r.notCreated ?? {}).slice(0, 300)}`);
    provider = { id: r.created.a.id, directory: ACME_DIRECTORY };
    changed(`created ACME provider (${new URL(ACME_DIRECTORY).host}, ${ACME_CHALLENGE ?? "TlsAlpn01"})`);
  } else if (provider.directory !== ACME_DIRECTORY) {
    throw new Error(
      `ACME provider exists with directory ${provider.directory}; the directory is immutable. ` +
        "Destroy the provider in the admin UI (or reset a not-yet-live server) and re-run.",
    );
  }

  if (ACME_CHALLENGE !== undefined && provider.challengeType !== undefined && provider.challengeType !== ACME_CHALLENGE) {
    // Existing provider with another challenge: switch it in place. If this Stalwart version treats the field as immutable the
    // call is rejected, nothing has changed and the message says so (apply-gateway.sh does this BEFORE touching any port).
    const r = await admin.call("x:AcmeProvider/set", { accountId, update: { [provider.id]: { challengeType: ACME_CHALLENGE } } });
    if (!r.updated || r.notUpdated) throw new Error(`ACME challenge type change to ${ACME_CHALLENGE} rejected: ${JSON.stringify(r.notUpdated ?? {}).slice(0, 300)}`);
    changed(`ACME challenge type: ${provider.challengeType} -> ${ACME_CHALLENGE}`);
  }

  const domains = (await admin.call("x:Domain/get", { accountId, ids: null })).list;
  const hostDomain = domains.find((d) => d.name === HOSTNAME);
  if (!hostDomain) throw new Error(`server domain ${HOSTNAME} missing (wizard default domain)`);
  const cm = hostDomain.certificateManagement;
  const subs = Object.keys(cm?.subjectAlternativeNames ?? {}).sort().join(",");
  if (cm?.["@type"] !== "Automatic" || cm.acmeProviderId !== provider.id || subs !== HOSTNAME) {
    // Exactly one SAN, the hostname written in full (an entry with a dot is used as written). An empty list would mean
    // "default names" (autoconfig./autodiscover./mta-sts. ...), which have no DNS and would fail validation.
    const r = await admin.call("x:Domain/set", {
      accountId,
      update: {
        [hostDomain.id]: {
          certificateManagement: { "@type": "Automatic", acmeProviderId: provider.id, subjectAlternativeNames: { [HOSTNAME]: true } },
        },
      },
    });
    if (!r.updated || r.notUpdated) throw new Error(`domain certificate management rejected: ${JSON.stringify(r.notUpdated ?? {}).slice(0, 300)}`);
    changed(`certificate management for ${HOSTNAME}: automatic (ACME)`);
    await reload(admin, accountId);
  }

  const cert = await waitFor(
    `ACME certificate for ${HOSTNAME} (needs DNS A ${HOSTNAME} -> this host and inbound 443)`,
    async () => {
      const list = (await admin.call("x:Certificate/get", { accountId, ids: null })).list;
      return list.find((c) => Object.keys(c.subjectAlternativeNames ?? {}).includes(HOSTNAME));
    },
    { timeoutMs: 240_000, intervalMs: 5000 },
  );
  log(`certificate present: issuer "${cert.issuer}", valid until ${cert.notValidAfter}`);

  const sys = (await admin.call("x:SystemSettings/get", { accountId, ids: ["singleton"] })).list[0];
  if (sys.defaultCertificateId !== cert.id) {
    // SMTP clients that send no SNI get this certificate.
    await admin.call("x:SystemSettings/set", { accountId, update: { singleton: { defaultCertificateId: cert.id } } });
    changed("default certificate set (clients without SNI)");
    await reload(admin, accountId);
  }
}

async function reload(admin, accountId) {
  // Registry edits are stored immediately but only take effect after a settings reload.
  await admin.call("x:Action/set", { accountId, create: { a: { "@type": "ReloadSettings" } } });
  log("reloaded server settings");
}

// ---- 4. outbound routing -----------------------------------------------------------------------------------------
async function ensureOutbound(admin, accountId) {
  const routes = (await admin.call("x:MtaRoute/get", { accountId, ids: null })).list;
  for (const [type, name] of [["Mx", "mx"], ["Local", "local"]]) {
    if (!routes.some((r) => r["@type"] === type && r.name === name)) {
      const r = await admin.call("x:MtaRoute/set", { accountId, create: { r: { "@type": type, name, description: `${name} route` } } });
      if (!r.created?.r) throw new Error(`route ${name} could not be created`);
      changed(`created ${type} route "${name}"`);
    }
  }
  const want = { else: "'mx'", match: { 0: { if: "is_local_domain(rcpt_domain)", then: "'local'" } } };
  const cur = (await admin.call("x:MtaOutboundStrategy/get", { accountId, ids: ["singleton"] })).list[0]?.route;
  const norm = (e) => JSON.stringify({ else: e?.else, match: Object.values(e?.match ?? {}).map((m) => [m.if, m.then]) });
  if (norm(cur) !== norm(want)) {
    await admin.call("x:MtaOutboundStrategy/set", { accountId, update: { singleton: { route: want } } });
    changed("outbound route strategy: local domains stay local, everything else -> MX delivery");
    await reload(admin, accountId);
  }
}

// ---- 4b. data-store backup target ---------------------------------------------------------------------------------
// Stalwart writes consistent, verified RocksDB backups to /backups (a root-only host directory mounted by compose.yaml).
// backup.sh triggers one on demand every night and archives it; this schedule is the safety net if cron fails.
async function ensureBackupTarget(admin, accountId) {
  const cur = (await admin.call("x:DataRetention/get", { accountId, ids: ["singleton"] })).list[0];
  const ok =
    cur.backupTarget?.["@type"] === "FileSystem" &&
    cur.backupTarget.path === "/backups" &&
    cur.backupSchedule?.["@type"] === "Daily" &&
    cur.backupSchedule.hour === 3 &&
    cur.backupSchedule.minute === 15 &&
    cur.backupVerify === "full";
  if (ok) return;
  const r = await admin.call("x:DataRetention/set", {
    accountId,
    update: {
      singleton: {
        backupTarget: { "@type": "FileSystem", path: "/backups" },
        backupSchedule: { "@type": "Daily", hour: 3, minute: 15 },
        backupVerify: "full",
      },
    },
  });
  if (r.notUpdated) throw new Error(`backup settings rejected: ${JSON.stringify(r.notUpdated).slice(0, 300)}`);
  changed("data-store backup: directory /backups, daily 03:15 (UTC), full read-back verification");
  await reload(admin, accountId);
}

// ---- 5. roles, provisioner, key ----------------------------------------------------------------------------------
async function ensureRoles(admin, accountId) {
  const existing = await admin.call("x:Role/get", { accountId, ids: null });
  const out = {};
  for (const [key, mark, perms] of [
    ["mailbox", ROLE_MARK_MAILBOX, MAILBOX_ROLE_PERMISSIONS],
    ["provisioner", ROLE_MARK_PROVISIONER, PROVISIONER_PERMISSIONS],
  ]) {
    const found = existing.list.find((r) => r.description === mark);
    if (!found) {
      const r = await admin.call("x:Role/set", { accountId, create: { r: { description: mark, enabledPermissions: toFlagSet(perms) } } });
      if (!r.created?.r) throw new Error(`role ${key} rejected`);
      out[key] = r.created.r.id;
      changed(`created role ${key} (${perms.length} permissions)`);
    } else {
      out[key] = found.id;
      if (!sameKeys(found.enabledPermissions, perms)) {
        await admin.call("x:Role/set", { accountId, update: { [found.id]: { enabledPermissions: toFlagSet(perms) } } });
        changed(`updated role ${key} permissions`);
      }
    }
  }
  return out;
}

async function listAccounts(c, accountId) {
  const q = await c.call("x:Account/query", { accountId });
  if (q.ids.length === 0) return [];
  return (await c.call("x:Account/get", { accountId, ids: q.ids })).list;
}

async function ensureProvisioner(admin, adminId, roleId) {
  const domainId = (await admin.call("x:Domain/get", { accountId: adminId, ids: null })).list.find((d) => d.name === HOSTNAME)?.id;
  if (!domainId) throw new Error(`server domain ${HOSTNAME} missing`);
  const found = (await listAccounts(admin, adminId)).find((a) => a.name === PROVISIONER_NAME && a.domainId === domainId);
  if (found) {
    const roleOk = found.roles?.["@type"] === "Custom" && Object.keys(found.roles.roleIds ?? {}).join() === roleId;
    if (!roleOk) {
      await admin.call("x:Account/set", {
        accountId: adminId,
        update: { [found.id]: { roles: { "@type": "Custom", roleIds: { [roleId]: true } } } },
      });
      changed("updated provisioning account role");
    }
    return found.id;
  }
  const r = await admin.call("x:Account/set", {
    accountId: adminId,
    create: {
      p: {
        "@type": "User",
        name: PROVISIONER_NAME,
        domainId,
        description: "Worker provisioning account (API key only, no password)",
        roles: { "@type": "Custom", roleIds: { [roleId]: true } },
      },
    },
  });
  if (!r.created?.p) throw new Error("provisioning account rejected");
  changed(`created provisioning account ${PROVISIONER_NAME}@${HOSTNAME} (no password credential)`);
  return r.created.p.id;
}

async function ensureProvisioningKey(admin, provisionerId) {
  // allowedIps stays EMPTY: the Worker's egress addresses are not fixed (Workers have no static egress IP). Scope, 30-day expiry and
  // rotation (`pnpm admin:key-audit`) are the controls until a fixed egress path exists.
  const wantPerms = { "@type": "Replace", permissions: toFlagSet(PROVISIONER_PERMISSIONS) };
  const current = readEnv(WORKER_ENV).get("STALWART_PROVISIONING_API_KEY");
  const keys = (await admin.call("x:ApiKey/get", { accountId: provisionerId, ids: null })).list;

  let usable = false;
  if (current && keys.length === 1) {
    try {
      await client(`Bearer ${current}`).session();
      usable = true;
    } catch {
      usable = false;
    }
  }

  if (!usable) {
    if (keys.length > 0) await admin.call("x:ApiKey/set", { accountId: provisionerId, destroy: keys.map((k) => k.id) });
    const r = await admin.call("x:ApiKey/set", {
      accountId: provisionerId,
      create: {
        k: {
          description: "Worker provisioning key (create-only, see docs/spikes/STALWART_SPIKE.md)",
          expiresAt: isoInDays(KEY_LIFETIME_DAYS),
          allowedIps: {},
          permissions: wantPerms,
        },
      },
    });
    const secret = r.created?.k?.secret;
    if (typeof secret !== "string") throw new Error("provisioning key rejected");
    writeEnv(WORKER_ENV, { STALWART_PROVISIONING_API_KEY: secret });
    changed(`created provisioning API key (expires in ${KEY_LIFETIME_DAYS} days, allowedIps empty) -> ${WORKER_ENV}`);
    return client(`Bearer ${secret}`);
  }

  const key = keys[0];
  const patch = {};
  const expiresAt = key.expiresAt ? Date.parse(key.expiresAt) : 0;
  if (!expiresAt || expiresAt - Date.now() < KEY_RENEW_BEFORE_DAYS * 86_400_000) patch.expiresAt = isoInDays(KEY_LIFETIME_DAYS);
  if (key.permissions?.["@type"] !== "Replace" || !sameKeys(key.permissions.permissions, PROVISIONER_PERMISSIONS)) {
    patch.permissions = wantPerms;
  }
  if (Object.keys(patch).length > 0) {
    await admin.call("x:ApiKey/set", { accountId: provisionerId, update: { [key.id]: patch } });
    changed(`updated provisioning API key (${Object.keys(patch).join(", ")})`);
  }
  return client(`Bearer ${current}`);
}

// ---- 6. mail domains ---------------------------------------------------------------------------------------------
async function ensureDomains(admin, adminId, prov, provId) {
  const have = new Set((await prov.call("x:Domain/get", { accountId: provId, ids: null })).list.map((d) => d.name));
  for (const name of MAIL_DOMAINS) {
    if (have.has(name)) continue;
    const r = await prov.call("x:Domain/set", { accountId: provId, create: { d: { name } } });
    if (!r.created?.d) throw new Error(`domain ${name} rejected`);
    changed(`created domain ${name} through the provisioning key`);
  }
  // Desired state the provisioning key cannot change (no sysDomainUpdate): DKIM automatic (keys generated by the
  // server, never rotated automatically while DNS is manual), DNS manual, no catch-all, no ACME for user domains.
  const domains = (await admin.call("x:Domain/get", { accountId: adminId, ids: null })).list;
  for (const name of MAIL_DOMAINS) {
    const d = domains.find((x) => x.name === name);
    const patch = {};
    if (d.dkimManagement?.["@type"] !== "Automatic") patch.dkimManagement = { "@type": "Automatic" };
    if (d.dnsManagement?.["@type"] !== "Manual") patch.dnsManagement = { "@type": "Manual" };
    if (d.catchAllAddress != null) patch.catchAllAddress = null;
    if (d.certificateManagement?.["@type"] !== "Manual") patch.certificateManagement = { "@type": "Manual" };
    if (Object.keys(patch).length > 0) {
      const r = await admin.call("x:Domain/set", { accountId: adminId, update: { [d.id]: patch } });
      if (r.notUpdated) throw new Error(`domain ${name} update rejected: ${JSON.stringify(r.notUpdated).slice(0, 300)}`);
      changed(`domain ${name}: ${Object.keys(patch).join(", ")}`);
    }
  }
  await waitFor(
    "DKIM keys for all mail domains",
    async () => {
      const list = (await prov.call("x:Domain/get", { accountId: provId, ids: null })).list;
      return MAIL_DOMAINS.every((n) => /_domainkey/.test(list.find((d) => d.name === n)?.dnsZoneFile ?? ""));
    },
    { timeoutMs: 90_000, intervalMs: 2000 },
  );
}

// ---- main ----------------------------------------------------------------------------------------------------------
async function main() {
  let admin;
  try {
    admin = await adminClientOrWizard();
  } catch (e) {
    if (e instanceof RestartRequested) {
      log("restart required (wizard); run again afterwards");
      process.exitCode = EXIT_RESTART;
      return;
    }
    throw e;
  }
  const adminId = await mgmtAccountId(admin);

  await ensureListeners(admin, adminId);
  await ensureAcme(admin, adminId);
  await ensureOutbound(admin, adminId);
  await ensureBackupTarget(admin, adminId);

  const roles = await ensureRoles(admin, adminId);
  const provisionerId = await ensureProvisioner(admin, adminId, roles.provisioner);
  const prov = await ensureProvisioningKey(admin, provisionerId);
  const provId = await mgmtAccountId(prov);

  if (readEnv(ADMIN_ENV).get("STALWART_MAILBOX_ROLE_ID") !== roles.mailbox) {
    writeEnv(ADMIN_ENV, { STALWART_MAILBOX_ROLE_ID: roles.mailbox });
    changed("recorded STALWART_MAILBOX_ROLE_ID");
  }
  await ensureDomains(admin, adminId, prov, provId);

  if (restartNeeded) {
    log(`${changes} change(s) applied; restart required (listener change). Run again after the restart.`);
    process.exitCode = EXIT_RESTART;
    return;
  }
  log(changes === 0 ? "no changes: everything already in place" : `done: ${changes} change(s) applied`);
}

main().catch((err) => {
  console.error(`[bootstrap-prod] FAILED: ${err.message}`);
  process.exitCode = 1;
});
