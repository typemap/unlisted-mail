#!/usr/bin/env node
// Idempotent bootstrap of the local Stalwart dev server. Safe to re-run; a second run changes nothing.
//
//   pnpm infra:bootstrap          (node --env-file-if-exists=.dev.vars infrastructure/stalwart/bootstrap.mjs)
//
// What it does, in order:
//   1. starts the compose stack (stalwart + mailsink) and waits for it to be healthy;
//   2. creates a dev self-signed TLS certificate for mail.localhost inside the stalwart volume and
//      exports ONLY the public certificate to infrastructure/stalwart/.generated/;
//   3. first run only: completes the Stalwart setup wizard. The one-time temporary administrator
//      password that Stalwart prints while unconfigured is read from the container log (no
//      STALWART_RECOVERY_ADMIN is ever set); the generated admin password goes to
//      infrastructure/.secrets/dev-admin.env (never .dev.vars: the Worker loads every key of that file);
//   4. registers the certificate and the submission listener (587), restarts the server if needed;
//   5. creates the scoped roles, the provisioning account and its API key;
//   6. through the provisioning key: the five .test domains (automatic DKIM) and two test mailboxes;
//   7. routes every non-local recipient to the mailsink container through a Relay route.
//
// Worker keys (STALWART_URL, STALWART_PROVISIONING_API_KEY) go to the repo-root .dev.vars. Admin/test-only keys
// (STALWART_ADMIN_PASSWORD, STALWART_TEST_MAILBOX_PASSWORD, STALWART_MAILBOX_ROLE_ID, DATABASE_URL_DIRECT) go to
// infrastructure/.secrets/dev-admin.env; any of them still in .dev.vars are moved out at start. Never printed.
import crypto from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { basicAuth } from "./jmap-client.mjs";
import {
  ADMIN_USER,
  CA_FILE,
  DOMAINS,
  GENERATED_DIR,
  PROVISIONER_DOMAIN,
  PROVISIONER_NAME,
  PROVISIONER_PERMISSIONS,
  MAILBOX_ROLE_PERMISSIONS,
  ROLE_MARK_MAILBOX,
  ROLE_MARK_PROVISIONER,
  SINK,
  STALWART_URL,
  TEST_MAILBOXES,
  compose,
  containerFileExists,
  ensureGeneratedDir,
  execClient,
  httpsClient,
  isoInDays,
  networkGateway,
  migrateAdminKeys,
  readKey,
  toFlagSet,
  writeKeys,
  waitFor,
} from "./common.mjs";

const MGMT_ACCOUNT_CAP = "urn:stalwart:jmap";
let changes = 0;
const log = (msg) => console.log(`[bootstrap] ${msg}`);
const changed = (msg) => {
  changes += 1;
  log(`+ ${msg}`);
};
const envValue = (key) => readKey(key) ?? process.env[key];
const randomSecret = () => crypto.randomBytes(32).toString("base64url"); // 256 bit
const sameKeys = (flags, list) => {
  const a = Object.keys(flags ?? {}).sort().join(",");
  const b = [...new Set(list)].sort().join(",");
  return a === b;
};

// -------------------------------------------------------------------------------------------
// 1. stack

function startStack() {
  log("starting compose stack (docker compose up -d --wait)");
  compose(["up", "-d", "--wait"]);
}

// -------------------------------------------------------------------------------------------
// 2. TLS certificate

const CERT_DIR = "/etc/stalwart/tls";

function ensureCertificateFiles() {
  if (!containerFileExists(`${CERT_DIR}/mail.localhost.crt`) || !containerFileExists(`${CERT_DIR}/mail.localhost.key`)) {
    const script = [
      "set -e",
      "umask 077",
      `mkdir -p ${CERT_DIR}`,
      `cd ${CERT_DIR}`,
      "openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825" +
        " -keyout mail.localhost.key -out mail.localhost.crt -subj /CN=mail.localhost" +
        " -addext subjectAltName=DNS:mail.localhost,DNS:localhost,IP:127.0.0.1,IP:::1" +
        " -addext basicConstraints=critical,CA:FALSE -addext extendedKeyUsage=serverAuth",
      "chmod 644 mail.localhost.crt",
    ].join("\n");
    // One-off container from the same image and volumes (so files are owned by the stalwart user).
    compose(["run", "--rm", "--no-deps", "-T", "--entrypoint", "sh", "stalwart", "-c", script]);
    changed("generated dev TLS certificate (CN mail.localhost, SAN localhost/127.0.0.1/::1)");
  }
  // Public certificate only; this is what clients and the Worker pin.
  const pem = compose(["exec", "-T", "stalwart", "cat", `${CERT_DIR}/mail.localhost.crt`]).stdout.toString("utf8");
  ensureGeneratedDir();
  writeFileSync(path.join(GENERATED_DIR, ".gitignore"), "*\n!.gitignore\n");
  writeFileSync(CA_FILE, pem);
}

// -------------------------------------------------------------------------------------------
// 3. first-run wizard

function temporaryAdminPassword() {
  const log_ = compose(["logs", "--no-color", "--no-log-prefix", "stalwart"]).stdout.toString("utf8");
  const all = [...log_.matchAll(/password:\s*(\S+)/g)];
  if (all.length === 0) throw new Error("temporary administrator password not found in the Stalwart log");
  return all[all.length - 1][1];
}

async function runWizard() {
  log("server is unconfigured: running the setup wizard");
  const wizard = execClient("admin", temporaryAdminPassword());
  const session = await wizard.session();
  const accountId = session.primaryAccounts[MGMT_ACCOUNT_CAP];
  const res = await wizard.call("x:Bootstrap/set", {
    accountId,
    update: {
      singleton: {
        defaultHostname: "mail.localhost",
        defaultDomain: PROVISIONER_DOMAIN,
        requestTlsCertificate: false, // no ACME: local only
        generateDkimKeys: true,
        tracer: { "@type": "Stdout", level: "info", ansi: false, enable: true },
      },
    },
  });
  const secret = res.updated?.singleton?.secret;
  if (typeof secret !== "string" || secret.length < 8) throw new Error("wizard did not return the administrator secret");
  // The secret is shown exactly once: persist it before doing anything else.
  writeKeys({ STALWART_ADMIN_PASSWORD: secret, STALWART_URL });
  process.env.STALWART_ADMIN_PASSWORD = secret;
  changed("setup wizard completed; admin password saved to infrastructure/.secrets/dev-admin.env");
  compose(["restart", "stalwart"]);
  await waitReadyInside();
}

async function waitReadyInside() {
  const probe = execClient("x", "x");
  await waitFor(
    "stalwart ready",
    async () => (await probe.request("GET", "/healthz/live")).status === 200,
    { timeoutMs: 90_000 },
  );
}

// -------------------------------------------------------------------------------------------
// 4. certificate + submission listener (via the container-internal listener; no TLS yet)

async function registerTlsAndListeners(adminPassword) {
  const admin = execClient(ADMIN_USER, adminPassword);
  const accountId = (await admin.session()).primaryAccounts[MGMT_ACCOUNT_CAP];
  let needRestart = false;

  const certs = await admin.call("x:Certificate/get", { accountId, ids: null });
  if (certs.list.length === 0) {
    const r = await admin.call("x:Certificate/set", {
      accountId,
      create: {
        c: {
          certificate: { "@type": "File", filePath: `${CERT_DIR}/mail.localhost.crt` },
          privateKey: { "@type": "File", filePath: `${CERT_DIR}/mail.localhost.key` },
        },
      },
    });
    if (!r.created?.c) throw new Error("certificate registration rejected");
    changed("registered TLS certificate");
    needRestart = true;
  }

  const listeners = await admin.call("x:NetworkListener/get", { accountId, ids: null });
  if (!listeners.list.some((l) => l.name === "submission")) {
    const r = await admin.call("x:NetworkListener/set", {
      accountId,
      create: { l: { name: "submission", bind: { "[::]:587": true }, protocol: "smtp", useTls: true, implicitTls: false } },
    });
    if (!r.created?.l) throw new Error("submission listener rejected");
    changed("created submission listener on 587 (STARTTLS, authentication required)");
    needRestart = true;
  }

  if (needRestart) {
    compose(["restart", "stalwart"]);
    await waitReadyInside();
  }
}

// -------------------------------------------------------------------------------------------
// 5-7. objects

async function main() {
  const moved = migrateAdminKeys();
  if (moved.length > 0) changed(`moved ${moved.join(", ")} from .dev.vars to infrastructure/.secrets/dev-admin.env`);
  startStack();
  ensureCertificateFiles();

  if (!containerFileExists("/etc/stalwart/config.json")) await runWizard();

  const adminPassword = envValue("STALWART_ADMIN_PASSWORD");
  if (!adminPassword) {
    throw new Error(
      "Stalwart is configured but STALWART_ADMIN_PASSWORD is missing from infrastructure/.secrets/dev-admin.env. " +
        "Local dev only: reset the data with `pnpm infra:reset` (destroys local test mail) and bootstrap again.",
    );
  }
  if (envValue("STALWART_URL") !== STALWART_URL) writeKeys({ STALWART_URL });

  await registerTlsAndListeners(adminPassword);

  await ensureDevAllowedIps(adminPassword);

  const admin = httpsClient(basicAuth(ADMIN_USER, adminPassword));
  await waitFor("https listener", async () => (await admin.request("GET", "/healthz/live")).status === 200, {
    timeoutMs: 60_000,
  });
  const adminId = (await admin.session()).primaryAccounts[MGMT_ACCOUNT_CAP];

  // Outbound containment first: nothing may be able to leave the machine before this is in place.
  await ensureOutboundSink(admin, adminId);

  const roles = await ensureRoles(admin, adminId);
  const provisionerId = await ensureProvisioner(admin, adminId, roles.provisioner);
  const provKeyClient = await ensureProvisioningKey(admin, provisionerId);
  const provId = (await provKeyClient.session()).primaryAccounts[MGMT_ACCOUNT_CAP];

  await ensureDomains(provKeyClient, provId);
  if (envValue("STALWART_MAILBOX_ROLE_ID") !== roles.mailbox) {
    writeKeys({ STALWART_MAILBOX_ROLE_ID: roles.mailbox });
    changed("recorded STALWART_MAILBOX_ROLE_ID");
  }
  await ensureMailboxes(admin, adminId, provKeyClient, provId, roles.mailbox);

  log(changes === 0 ? "no changes: everything already in place" : `done: ${changes} change(s) applied`);
}

/**
 * DEV ONLY. Tests send mail to nonexistent recipients and fail logins on purpose, which trips Stalwart's
 * abuse auto-ban and blocks the docker gateway (the source IP of every published-port request).
 * Exempt the gateway and loopback (AllowedIp) and lift any ban already recorded (BlockedIp).
 * Production must NOT have this exemption (see infrastructure/README.md). Uses the container-internal
 * listener so it works even while the gateway is banned.
 */
async function ensureDevAllowedIps(adminPassword) {
  const admin = execClient(ADMIN_USER, adminPassword);
  const accountId = (await admin.session()).primaryAccounts[MGMT_ACCOUNT_CAP];
  const gateway = networkGateway();
  const wanted = [gateway, "127.0.0.1", "::1"];
  const allowed = await admin.call("x:AllowedIp/get", { accountId, ids: null });
  const have = new Set(allowed.list.map((a) => a.address));
  for (const address of wanted) {
    if (have.has(address)) continue;
    const r = await admin.call("x:AllowedIp/set", {
      accountId,
      create: { a: { address, reason: "private-mail dev: exempt docker gateway/loopback from auto-ban (dev only)" } },
    });
    if (!r.created?.a) throw new Error(`allowed-ip ${address} rejected: ${r.notCreated?.a?.type ?? "unknown"}`);
    changed(`dev: exempted ${address} from abuse auto-ban (AllowedIp)`);
  }
  const blocked = await admin.call("x:BlockedIp/get", { accountId, ids: null });
  const stale = blocked.list.filter((b) => wanted.includes(b.address));
  if (stale.length > 0) {
    await admin.call("x:BlockedIp/set", { accountId, destroy: stale.map((b) => b.id) });
    changed(`dev: removed ${stale.length} existing ban(s) for the docker gateway/loopback`);
    compose(["restart", "stalwart"]); // blocked IPs are cached in memory
    await waitReadyInside();
  }
}

async function ensureRoles(admin, accountId) {
  const existing = await admin.call("x:Role/get", { accountId, ids: null });
  const out = {};
  for (const [key, mark, perms] of [
    ["mailbox", ROLE_MARK_MAILBOX, MAILBOX_ROLE_PERMISSIONS],
    ["provisioner", ROLE_MARK_PROVISIONER, PROVISIONER_PERMISSIONS],
  ]) {
    const found = existing.list.find((r) => r.description === mark);
    if (!found) {
      const r = await admin.call("x:Role/set", {
        accountId,
        create: { r: { description: mark, enabledPermissions: toFlagSet(perms) } },
      });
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

async function listAccounts(client, accountId) {
  const q = await client.call("x:Account/query", { accountId });
  if (q.ids.length === 0) return [];
  return (await client.call("x:Account/get", { accountId, ids: q.ids })).list;
}

async function domainIdByName(client, accountId, name) {
  const doms = await client.call("x:Domain/get", { accountId, ids: null });
  return doms.list.find((d) => d.name === name)?.id;
}

async function ensureProvisioner(admin, adminId, roleId) {
  const domainId = await domainIdByName(admin, adminId, PROVISIONER_DOMAIN);
  if (!domainId) throw new Error(`domain ${PROVISIONER_DOMAIN} missing (wizard default domain)`);
  const accounts = await listAccounts(admin, adminId);
  const found = accounts.find((a) => a.name === PROVISIONER_NAME && a.domainId === domainId);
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
  changed(`created provisioning account ${PROVISIONER_NAME}@${PROVISIONER_DOMAIN} (no password credential)`);
  return r.created.p.id;
}

const KEY_LIFETIME_DAYS = 30;
const KEY_RENEW_BEFORE_DAYS = 7;

async function ensureProvisioningKey(admin, provisionerId) {
  const gateway = networkGateway();
  const wantIps = { [`${gateway}/32`]: true };
  const wantPerms = { "@type": "Replace", permissions: toFlagSet(PROVISIONER_PERMISSIONS) };

  const current = envValue("STALWART_PROVISIONING_API_KEY");
  const keys = (await admin.call("x:ApiKey/get", { accountId: provisionerId, ids: null })).list;

  let usable = false;
  if (current && keys.length === 1) {
    try {
      await httpsClient(`Bearer ${current}`).session();
      usable = true;
    } catch {
      usable = false;
    }
  }

  if (!usable) {
    if (keys.length > 0) {
      await admin.call("x:ApiKey/set", { accountId: provisionerId, destroy: keys.map((k) => k.id) });
    }
    const r = await admin.call("x:ApiKey/set", {
      accountId: provisionerId,
      create: {
        k: {
          description: "Worker provisioning key (create-only, see docs/spikes/STALWART_SPIKE.md)",
          expiresAt: isoInDays(KEY_LIFETIME_DAYS),
          allowedIps: wantIps,
          permissions: wantPerms,
        },
      },
    });
    const secret = r.created?.k?.secret;
    if (typeof secret !== "string") throw new Error("provisioning key rejected");
    writeKeys({
      STALWART_PROVISIONING_API_KEY: secret,
      ...(typeof r.created.k.id === "string" ? { STALWART_PROVISIONING_API_KEY_ID: r.created.k.id } : {}),
    });
    process.env.STALWART_PROVISIONING_API_KEY = secret;
    changed(`created provisioning API key (expires in ${KEY_LIFETIME_DAYS} days, allowedIps ${gateway}/32)`);
    return httpsClient(`Bearer ${secret}`);
  }

  // Existing, working key: keep it aligned with the desired scope and renew before expiry.
  const key = keys[0];
  // The single working key is the current one: make sure its id is recorded for the key audit.
  if (readKey("STALWART_PROVISIONING_API_KEY_ID") !== key.id) writeKeys({ STALWART_PROVISIONING_API_KEY_ID: key.id });
  const patch = {};
  const expiresAt = key.expiresAt ? Date.parse(key.expiresAt) : 0;
  if (!expiresAt || expiresAt - Date.now() < KEY_RENEW_BEFORE_DAYS * 86_400_000) patch.expiresAt = isoInDays(KEY_LIFETIME_DAYS);
  const stripHost = (k) => k.replace(/\/32$/, "");
  if (Object.keys(key.allowedIps ?? {}).map(stripHost).sort().join() !== Object.keys(wantIps).map(stripHost).sort().join()) {
    patch.allowedIps = wantIps;
  }
  if (key.permissions?.["@type"] !== "Replace" || !sameKeys(key.permissions.permissions, PROVISIONER_PERMISSIONS)) {
    patch.permissions = wantPerms;
  }
  if (Object.keys(patch).length > 0) {
    await admin.call("x:ApiKey/set", { accountId: provisionerId, update: { [key.id]: patch } });
    changed(`updated provisioning API key (${Object.keys(patch).join(", ")})`);
  }
  return httpsClient(`Bearer ${current}`);
}

async function ensureDomains(prov, provId) {
  const have = new Set((await prov.call("x:Domain/get", { accountId: provId, ids: null })).list.map((d) => d.name));
  for (const name of DOMAINS) {
    if (have.has(name)) continue;
    const r = await prov.call("x:Domain/set", { accountId: provId, create: { d: { name } } });
    if (!r.created?.d) throw new Error(`domain ${name} rejected`);
    changed(`created domain ${name} (DKIM: automatic)`);
  }
  // DKIM keys are generated by a server task shortly after domain creation.
  await waitFor(
    "DKIM keys for all domains",
    async () => {
      const list = (await prov.call("x:Domain/get", { accountId: provId, ids: null })).list;
      return DOMAINS.every((n) => /_domainkey/.test(list.find((d) => d.name === n)?.dnsZoneFile ?? ""));
    },
    { timeoutMs: 60_000, intervalMs: 1500 },
  );
}

async function loginWorks(address, password) {
  try {
    await httpsClient(basicAuth(address, password)).session();
    return true;
  } catch {
    return false;
  }
}

async function ensureMailboxes(admin, adminId, prov, provId, mailboxRoleId) {
  let password = envValue("STALWART_TEST_MAILBOX_PASSWORD");
  if (!password) {
    password = randomSecret();
    writeKeys({ STALWART_TEST_MAILBOX_PASSWORD: password });
    changed("generated STALWART_TEST_MAILBOX_PASSWORD");
  }
  const domains = (await prov.call("x:Domain/get", { accountId: provId, ids: null })).list;
  const accounts = await listAccounts(prov, provId);

  for (const mb of TEST_MAILBOXES) {
    const domainId = domains.find((d) => d.name === mb.domain)?.id;
    const address = `${mb.name}@${mb.domain}`;
    const found = accounts.find((a) => a.name === mb.name && a.domainId === domainId);
    if (!found) {
      const r = await prov.call("x:Account/set", {
        accountId: provId,
        create: {
          m: {
            "@type": "User",
            name: mb.name,
            domainId,
            description: "Local test mailbox",
            roles: { "@type": "Custom", roleIds: { [mailboxRoleId]: true } },
            credentials: { 0: { "@type": "Password", secret: password } },
          },
        },
      });
      if (!r.created?.m) throw new Error(`mailbox ${address} rejected`);
      changed(`created mailbox ${address} through the provisioning key`);
    } else if (!(await loginWorks(address, password))) {
      // The provisioning key cannot (by design) change credentials; only the admin may.
      await admin.call("x:Account/set", {
        accountId: adminId,
        update: { [found.id]: { credentials: { 0: { "@type": "Password", secret: password } } } },
      });
      changed(`reset password of ${address} (admin)`);
    }
  }
}

async function ensureOutboundSink(admin, accountId) {
  let reloadNeeded = false;
  const routes = await admin.call("x:MtaRoute/get", { accountId, ids: null });
  const found = routes.list.find((r) => r.name === SINK.routeName);
  if (!found) {
    const r = await admin.call("x:MtaRoute/set", {
      accountId,
      create: {
        s: {
          "@type": "Relay",
          name: SINK.routeName,
          description: "Dev sink: every non-local recipient goes to Mailpit, never to the internet",
          host: SINK.host,
          port: SINK.port,
          protocol: "smtp",
          implicitTls: false,
          allowInvalidCerts: true,
        },
      },
    });
    if (!r.created?.s) throw new Error("sink relay route rejected");
    changed(`created Relay route ${SINK.routeName} -> ${SINK.host}:${SINK.port}`);
    reloadNeeded = true;
  } else if (found["@type"] !== "Relay" || found.host !== SINK.host || found.port !== SINK.port) {
    await admin.call("x:MtaRoute/set", {
      accountId,
      update: { [found.id]: { host: SINK.host, port: SINK.port } },
    });
    changed("corrected sink relay route target");
    reloadNeeded = true;
  }

  const wantRoute = {
    else: `'${SINK.routeName}'`,
    match: { 0: { if: "is_local_domain(rcpt_domain)", then: "'local'" } },
  };
  const strategy = await admin.call("x:MtaOutboundStrategy/get", { accountId, ids: ["singleton"] });
  const cur = strategy.list[0]?.route;
  const norm = (e) => JSON.stringify({ else: e?.else, match: Object.values(e?.match ?? {}).map((m) => [m.if, m.then]) });
  if (norm(cur) !== norm(wantRoute)) {
    await admin.call("x:MtaOutboundStrategy/set", { accountId, update: { singleton: { route: wantRoute } } });
    changed(`outbound route strategy: local domains stay local, everything else -> ${SINK.routeName}`);
    reloadNeeded = true;
  }

  // Defence in depth: remove the built-in MX route so that, even if the strategy expression were
  // ever wrong or not yet loaded, there is no route that can resolve MX records and deliver to the internet.
  const mx = (await admin.call("x:MtaRoute/get", { accountId, ids: null })).list.find((r) => r["@type"] === "Mx");
  if (mx) {
    await admin.call("x:MtaRoute/set", { accountId, destroy: [mx.id] });
    changed("removed the built-in MX delivery route (no route to the internet remains)");
    reloadNeeded = true;
  }

  if (reloadNeeded) {
    // Registry edits are stored immediately but only take effect after a settings reload.
    await admin.call("x:Action/set", { accountId, create: { a: { "@type": "ReloadSettings" } } });
    changed("reloaded server settings");
  }
}

main().catch((err) => {
  console.error(`[bootstrap] FAILED: ${err.message}`);
  process.exitCode = 1;
});
