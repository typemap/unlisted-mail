#!/usr/bin/env node
// Re-runnable evidence generator for docs/spikes/STALWART_SPIKE.md (questions Q-01, Q-02, Q-03, Q-06, Q-19, Q-13).
//
//   pnpm infra:spike        (node --env-file=.dev.vars --env-file=infrastructure/.secrets/dev-admin.env infrastructure/stalwart/spike.mjs)
//
// Local only. It creates throw-away accounts (spike-*), roles (spike:*) and one domain (spike-q01.test) on the
// local Stalwart, prints redacted request/response evidence, and removes everything again at the end.
// It never prints secrets: every field named secret/password is redacted, armored PGP blocks are summarised.
// The OpenPGP private keys it generates live only in a temp directory that is deleted on exit.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { spawnSync } from "node:child_process";
import nodemailer from "nodemailer";
import * as openpgp from "openpgp";
import { basicAuth } from "./jmap-client.mjs";
import {
  ADMIN_USER,
  CA_FILE,
  MAILBOX_PERMISSIONS,
  PROVISIONER_PERMISSIONS,
  ROLE_MARK_MAILBOX,
  compose,
  dockerBinary,
  httpsClient,
  isoInDays,
  sleep,
  toFlagSet,
  waitFor,
} from "./common.mjs";
import { readFileSync } from "node:fs";

const MGMT = "urn:stalwart:jmap";
const MAIL = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];
const MGMT_USING = ["urn:ietf:params:jmap:core", MGMT];
const ca = readFileSync(CA_FILE);
const mbPassword = process.env.STALWART_TEST_MAILBOX_PASSWORD;
const adminPassword = process.env.STALWART_ADMIN_PASSWORD;
const provKey = process.env.STALWART_PROVISIONING_API_KEY;
if (!mbPassword || !adminPassword || !provKey) {
  console.error("missing STALWART_* variables: run `pnpm infra:bootstrap` and use `pnpm infra:spike`");
  process.exit(1);
}

// ------------------------------------------------------------------------------------------------ output

const redact = (key, value) => {
  if (typeof value === "string") {
    if (/secret|password|pass$/i.test(key)) return `<redacted:${value.length}>`;
    if (value.includes("-----BEGIN PGP")) return `<armored PGP block, ${value.length} chars>`;
    if (value.length > 300) return `${value.slice(0, 120)}...<${value.length} chars>`;
  }
  return value;
};
const compact = (v) => JSON.stringify(v, redact);
const section = (t) => console.log(`\n=== ${t} ===`);
const note = (t) => console.log(`# ${t}`);
const show = (label, v, max = 700) => {
  const s = typeof v === "string" ? v : compact(v);
  console.log(`${label}: ${s.length > max ? `${s.slice(0, max)}...` : s}`);
};
const attempt = async (label, fn, max = 420) => {
  try {
    const v = await fn();
    show(`${label} -> OK`, v, max);
    return { ok: true, value: v };
  } catch (e) {
    show(`${label} -> DENIED`, `${e.type ?? e.status ?? e.name}: ${e.detail ?? e.message}`, max);
    return { ok: false, error: e };
  }
};

// ------------------------------------------------------------------------------------------------ clients

const admin = httpsClient(basicAuth(ADMIN_USER, adminPassword));
const adminId = (await admin.session()).primaryAccounts[MGMT];
const prov = httpsClient(`Bearer ${provKey}`);
const provId = (await prov.session()).primaryAccounts[MGMT];
const mailbox = (address, password = mbPassword) => httpsClient(basicAuth(address, password));
const bearer = (secret) => httpsClient(`Bearer ${secret}`);

const created = { accounts: [], roles: [], domains: [] };

async function rolesByDescription() {
  return (await admin.call("x:Role/get", { accountId: adminId, ids: null })).list;
}
async function createRole(description, perms) {
  const r = await admin.call("x:Role/set", {
    accountId: adminId,
    create: { r: { description, enabledPermissions: toFlagSet(perms) } },
  });
  created.roles.push(r.created.r.id);
  return r.created.r.id;
}
async function domainId(client, accountId, name) {
  return (await client.call("x:Domain/get", { accountId, ids: null })).list.find((d) => d.name === name)?.id;
}
async function cleanupLeftovers() {
  const q = await admin.call("x:Account/query", { accountId: adminId });
  const list = q.ids.length ? (await admin.call("x:Account/get", { accountId: adminId, ids: q.ids })).list : [];
  const old = list.filter((a) => a.name.startsWith("spike-")).map((a) => a.id);
  if (old.length) await admin.call("x:Account/set", { accountId: adminId, destroy: old });
  const roles = (await rolesByDescription()).filter((r) => r.description?.startsWith("spike:")).map((r) => r.id);
  if (roles.length) await admin.call("x:Role/set", { accountId: adminId, destroy: roles });
  const dom = (await admin.call("x:Domain/get", { accountId: adminId, ids: null })).list.find((d) => d.name === "spike-q01.test");
  if (dom) await admin.call("x:Domain/set", { accountId: adminId, destroy: [dom.id] });
}

const tmp = mkdtempSync(path.join(tmpdir(), "pm-spike-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true })); // private keys never outlive the run

const inbound = (to, subject, text) =>
  nodemailer
    .createTransport({ host: "127.0.0.1", port: 2525, secure: false, opportunisticTLS: true, tls: { ca } })
    .sendMail({ envelope: { from: "ext@external.test", to: [to] }, from: "ext@external.test", to, subject, text });

const smtpSubmit = async (user, pass, to) => {
  try {
    const t = nodemailer.createTransport({
      host: "127.0.0.1", port: 2587, secure: false, requireTLS: true, auth: { user, pass }, tls: { ca },
    });
    const r = await t.sendMail({ from: user, to, subject: "perm probe", text: "x" });
    return `accepted ${r.accepted.join()}`;
  } catch (e) {
    return `REJECTED ${e.responseCode ?? e.code}: ${String(e.response ?? e.message).slice(0, 90)}`;
  }
};

const imapLogin = (user, pass) =>
  new Promise((resolve) => {
    const s = tls.connect({ host: "127.0.0.1", port: 2993, ca, servername: "localhost" });
    let buf = "";
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        s.destroy();
        resolve(v);
      }
    };
    s.setEncoding("utf8");
    s.on("data", (d) => {
      buf += d;
      const line = buf.split(/\r?\n/).find((l) => l.startsWith("a1 "));
      if (line) finish(line.replace(/\[CAPABILITY[^\]]*\]/, "[CAPABILITY ...]").slice(0, 100));
    });
    s.on("secureConnect", () => setTimeout(() => s.write(`a1 LOGIN "${user}" "${pass}"\r\n`), 300));
    s.on("close", () => finish("connection closed by server without OK (login not accepted)"));
    s.on("error", (e) => finish(`ERR ${e.message}`));
    setTimeout(() => finish("no reply within 6s (login not accepted)"), 6000);
  });

async function jmapSubmit(client, accountId, address) {
  try {
    const ids = await client.call("Identity/get", { accountId, ids: null }, MAIL);
    const mbs = (await client.call("Mailbox/get", { accountId, ids: null }, MAIL)).list;
    const drafts = mbs.find((m) => m.role === "drafts")?.id ?? mbs[0].id;
    const e = await client.call("Email/set", {
      accountId,
      create: { d: { mailboxIds: { [drafts]: true }, keywords: { $draft: true }, from: [{ email: address }], to: [{ email: "bob@beta.test" }], subject: "jmap submit probe", bodyStructure: { type: "text/plain", partId: "p" }, bodyValues: { p: { value: "hi" } } } },
    }, MAIL);
    const s = await client.call("EmailSubmission/set", { accountId, create: { s: { identityId: ids.list[0].id, emailId: e.created.d.id } } }, MAIL);
    return s.created ? "accepted" : `REJECTED ${compact(s.notCreated).slice(0, 120)}`;
  } catch (e) {
    return `REJECTED ${e.type ?? ""} ${e.detail ?? e.message}`.slice(0, 140);
  }
}

// ============================================================================================ main

await cleanupLeftovers();
const mailboxRole = (await rolesByDescription()).find((r) => r.description === ROLE_MARK_MAILBOX).id;
const betaDomain = await domainId(admin, adminId, "beta.test");

// ------------------------------------------------------------------------------------------------ Q-01
section("Q-01: provisioning key scope");
const provAccount = (await admin.call("x:Account/get", { accountId: adminId, ids: (await admin.call("x:Account/query", { accountId: adminId })).ids })).list.find((a) => a.name === "provisioner");
note("effective configuration of the provisioning key and its account (secret masked by the server and by this script)");
show("provisioner account", { name: provAccount.name, roles: provAccount.roles, permissions: provAccount.permissions, credentials: provAccount.credentials });
const provKeys = (await admin.call("x:ApiKey/get", { accountId: provAccount.id, ids: null })).list;
show("provisioning key object", provKeys.map((k) => ({ description: k.description, expiresAt: k.expiresAt, allowedIps: k.allowedIps, permissionMode: k.permissions?.["@type"], permissionCount: Object.keys(k.permissions?.permissions ?? {}).length })));
show("granted sys* permissions", Object.keys(provKeys[0].permissions.permissions).filter((p) => p.startsWith("sys")).sort());

note("A1. what the key CAN do");
const newDomain = await attempt("x:Domain/set create spike-q01.test (prov key)", () => prov.call("x:Domain/set", { accountId: provId, create: { d: { name: "spike-q01.test" } } }));
const spikeDomainId = newDomain.value?.created?.d?.id;
const aliasDomain = betaDomain;
const mk = await attempt("x:Account/set create mailbox with Password credential + alias + quota (prov key)", () =>
  prov.call("x:Account/set", {
    accountId: provId,
    create: {
      a: {
        "@type": "User", name: "spike-a", domainId: betaDomain, description: "spike",
        roles: { "@type": "Custom", roleIds: { [mailboxRole]: true } },
        credentials: { 0: { "@type": "Password", secret: mbPassword } },
        aliases: { 0: { name: "spike-a-alias", domainId: aliasDomain, enable: true } },
        quotas: { maxDiskQuota: 52428800 },
      },
    },
  }),
);
const spikeAId = mk.value?.created?.a?.id;
const dkimWait = await waitFor("dkim for spike domain", async () => /_domainkey/.test((await prov.call("x:Domain/get", { accountId: provId, ids: [spikeDomainId] })).list[0]?.dnsZoneFile ?? ""), { timeoutMs: 30000 }).then(() => "DKIM TXT records present in dnsZoneFile (automatic)").catch((e) => e.message);
show("DKIM for new domain", dkimWait);
if (spikeAId) {
  const got = (await prov.call("x:Account/get", { accountId: provId, ids: [spikeAId] })).list[0];
  show("x:Account/get on the new account (prov key)", { name: got.name, aliases: got.aliases, credentials: got.credentials, quotas: got.quotas });
  const login = await mailbox("spike-a@beta.test").session().then(() => "mailbox password from creation works for JMAP").catch((e) => `login failed ${e.status}`);
  show("login with the credential set at creation", login);
}
await attempt("x:Domain/get + x:Account/query (prov key)", async () => ({
  domains: (await prov.call("x:Domain/get", { accountId: provId, ids: null })).list.length,
  accounts: (await prov.call("x:Account/query", { accountId: provId })).ids.length,
}));

note("A2. what the key CANNOT do (all attempted with the real key)");
const alice = (await admin.call("x:Account/get", { accountId: adminId, ids: (await admin.call("x:Account/query", { accountId: adminId })).ids })).list.find((a) => a.name === "alice");
await attempt("x:Account/set update description of spike-a", () => prov.call("x:Account/set", { accountId: provId, update: { [spikeAId]: { description: "changed" } } }));
await attempt("x:Account/set update credentials (password) of spike-a", () => prov.call("x:Account/set", { accountId: provId, update: { [spikeAId]: { credentials: { 0: { "@type": "Password", secret: "Another-Strong-Pass-123456" } } } } }));
await attempt("x:Account/set update permissions of spike-a (toggle disable)", () => prov.call("x:Account/set", { accountId: provId, update: { [spikeAId]: { permissions: { "@type": "Merge", disabledPermissions: { authenticate: true } } } } }));
await attempt("x:Account/set update admin account", () => prov.call("x:Account/set", { accountId: provId, update: { [adminId]: { description: "x" } } }));
await attempt("x:Account/set destroy spike-a", () => prov.call("x:Account/set", { accountId: provId, destroy: [spikeAId] }));
await attempt("x:Domain/set destroy spike-q01.test", () => prov.call("x:Domain/set", { accountId: provId, destroy: [spikeDomainId] }));
await attempt("x:ApiKey/set create key for spike-a (accountId = spike-a)", () => prov.call("x:ApiKey/set", { accountId: spikeAId, create: { k: { description: "x", permissions: { "@type": "Inherit" } } } }));
await attempt("x:ApiKey/set create key for admin (accountId = admin)", () => prov.call("x:ApiKey/set", { accountId: adminId, create: { k: { description: "x", permissions: { "@type": "Inherit" } } } }));
await attempt("x:ApiKey/get own keys", () => prov.call("x:ApiKey/get", { accountId: provId, ids: null }));
await attempt("x:AccountPassword/set on spike-a", () => prov.call("x:AccountPassword/set", { accountId: spikeAId, update: { singleton: { secret: "Another-Strong-Pass-123456" } } }));
await attempt("x:PublicKey/set on spike-a (register at-rest key for another account)", () => prov.call("x:PublicKey/set", { accountId: spikeAId, create: { k: { key: "x" } } }));
await attempt("x:AccountSettings/set on spike-a (at-rest settings of another account)", () => prov.call("x:AccountSettings/set", { accountId: spikeAId, update: { singleton: { encryptionAtRest: { "@type": "Disabled" } } } }));
await attempt("Email/query on alice's mail (accountId = alice)", () => prov.call("Email/query", { accountId: alice.id }, MAIL));
await attempt("x:Role/get", () => prov.call("x:Role/get", { accountId: provId, ids: null }));
await attempt("x:MtaRoute/set (change outbound routing)", () => prov.call("x:MtaRoute/set", { accountId: provId, create: { r: { "@type": "Relay", name: "evil", host: "example.com", port: 25 } } }));
await attempt("x:Certificate/get / x:NetworkListener/get / x:Action/set", async () => ({ cert: await prov.call("x:Certificate/get", { accountId: provId, ids: null }).then(() => "ok", (e) => e.type), listener: await prov.call("x:NetworkListener/get", { accountId: provId, ids: null }).then(() => "ok", (e) => e.type), action: await prov.call("x:Action/set", { accountId: provId, create: { a: { "@type": "ReloadSettings" } } }).then(() => "ok", (e) => e.type) }));
const masked = (await prov.call("x:Account/get", { accountId: provId, ids: [adminId] })).list[0];
show("sysAccountGet on the admin account (credential masking)", { name: masked.name, roles: masked.roles, credentials: masked.credentials });

note("A3. sysAccountUpdate is NOT separable from credential changes (variant provisioner with sysAccountUpdate added)");
const variantRole = await createRole("spike:prov+update", [...PROVISIONER_PERMISSIONS, "sysAccountUpdate"]);
const variantAcc = await admin.call("x:Account/set", { accountId: adminId, create: { v: { "@type": "User", name: "spike-prov2", domainId: betaDomain, roles: { "@type": "Custom", roleIds: { [variantRole]: true } } } } });
created.accounts.push(variantAcc.created.v.id);
const vKey = (await admin.call("x:ApiKey/set", { accountId: variantAcc.created.v.id, create: { k: { description: "spike", expiresAt: isoInDays(1), permissions: { "@type": "Replace", permissions: toFlagSet([...PROVISIONER_PERMISSIONS, "sysAccountUpdate"]) } } } })).created.k.secret;
const v = bearer(vKey);
await attempt("variant key: change spike-a password (credentials/0/secret)", () => v.call("x:Account/set", { accountId: variantAcc.created.v.id, update: { [spikeAId]: { "credentials/0/secret": "Changed-By-Variant-Key-123456" } } }));
show("spike-a login with the NEW password afterwards", await mailbox("spike-a@beta.test", "Changed-By-Variant-Key-123456").session().then(() => "works: credentials of an existing mailbox were replaced", (e) => `no (${e.status})`));
await attempt("variant key: toggle disable (permissions Merge disabledPermissions.authenticate)", () => v.call("x:Account/set", { accountId: variantAcc.created.v.id, update: { [spikeAId]: { permissions: { "@type": "Merge", disabledPermissions: { authenticate: true } } } } }));
await attempt("variant key: update the ADMIN account", () => v.call("x:Account/set", { accountId: variantAcc.created.v.id, update: { [adminId]: { description: "x" } } }));
await admin.call("x:Account/set", { accountId: adminId, update: { [spikeAId]: { permissions: { "@type": "Inherit" }, credentials: { 0: { "@type": "Password", secret: mbPassword } } } } });

note("A4. key lifetime and source-address restriction");
const keyOf = async (accountId, perms, extra = {}) => (await admin.call("x:ApiKey/set", { accountId, create: { k: { description: "spike", expiresAt: isoInDays(1), permissions: { "@type": "Replace", permissions: toFlagSet(perms) }, ...extra } } })).created.k.secret;
const shortKey = await keyOf(spikeAId, MAILBOX_PERMISSIONS, { expiresAt: new Date(Date.now() + 3000).toISOString().replace(/\.\d+Z$/, "Z") });
show("key with expiresAt = now+3s, immediately", await bearer(shortKey).session().then(() => "HTTP 200", (e) => `HTTP ${e.status}`));
await sleep(5000);
show("same key after expiry", await bearer(shortKey).session().then(() => "HTTP 200", (e) => `HTTP ${e.status}`));
const ipKey = await keyOf(spikeAId, MAILBOX_PERMISSIONS, { allowedIps: { "10.9.9.9/32": true } });
show("key with allowedIps=[10.9.9.9/32], called from the docker gateway address", await bearer(ipKey).session().then(() => "HTTP 200", (e) => `HTTP ${e.status}`));
show("provisioning key (allowedIps = docker network gateway), called from host", await prov.session().then(() => "HTTP 200", (e) => `HTTP ${e.status}`));

note("A5. per-mailbox credential type and what each can reach (mailbox account = spike-a)");
const jmapOnlyKey = await keyOf(spikeAId, MAILBOX_PERMISSIONS.filter((p) => p !== "emailSend" && !p.startsWith("jmapEmailSubmission") && !p.startsWith("sys")));
const kc = bearer(jmapOnlyKey);
show("API key (Replace: JMAP mail methods only): JMAP session", await kc.session().then(() => "HTTP 200", (e) => `HTTP ${e.status}`));
show("API key: Email/query", await kc.call("Email/query", { accountId: spikeAId }, MAIL).then((r) => `ok (${r.ids.length} ids)`, (e) => `${e.type}`));
show("API key: EmailSubmission/set", await kc.call("EmailSubmission/set", { accountId: spikeAId, create: { s: { identityId: "a", emailId: "a" } } }, MAIL).then(() => "accepted", (e) => `DENIED ${e.type}`));
show("API key used as SMTP AUTH password on 587", await smtpSubmit("spike-a@beta.test", jmapOnlyKey, "bob@beta.test"));
show("API key used as IMAP LOGIN password on 993", await imapLogin("spike-a@beta.test", jmapOnlyKey));
const noAuthKey = await keyOf(spikeAId, MAILBOX_PERMISSIONS.filter((p) => p !== "authenticate"));
show("API key without the 'authenticate' permission", await bearer(noAuthKey).session().then(() => "HTTP 200", (e) => `HTTP ${e.status}`));
note("password credential: matrix over account roles (mailbox role variants applied to spike-a by the admin)");
const variants = {
  "mailbox role (as bootstrapped)": MAILBOX_PERMISSIONS,
  "minus emailSend": MAILBOX_PERMISSIONS.filter((p) => p !== "emailSend"),
  "minus jmapEmailSubmission*": MAILBOX_PERMISSIONS.filter((p) => !p.startsWith("jmapEmailSubmission")),
  "plus imapAuthenticate/imap*": [...MAILBOX_PERMISSIONS, "imapAuthenticate", "imapList", "imapSelect", "imapFetch", "imapCapability", "imapNamespace"],
};
const spikeA = mailbox("spike-a@beta.test");
for (const [name, perms] of Object.entries(variants)) {
  const rid = await createRole(`spike:${name}`, perms);
  await admin.call("x:Account/set", { accountId: adminId, update: { [spikeAId]: { roles: { "@type": "Custom", roleIds: { [rid]: true } } } } });
  await sleep(300);
  console.log(`  role "${name}":`);
  console.log(`    JMAP session       : ${await spikeA.session().then(() => "ok", (e) => `REJECTED ${e.status}`)}`);
  console.log(`    IMAPS LOGIN (2993) : ${await imapLogin("spike-a@beta.test", mbPassword)}`);
  console.log(`    SMTP AUTH+send(2587): ${await smtpSubmit("spike-a@beta.test", mbPassword, "bob@beta.test")}`);
  console.log(`    JMAP EmailSubmission: ${await jmapSubmit(spikeA, spikeAId, "spike-a@beta.test")}`);
}
await admin.call("x:Account/set", { accountId: adminId, update: { [spikeAId]: { roles: { "@type": "Custom", roleIds: { [mailboxRole]: true } } } } });
const selfKeyRole = await createRole("spike:mailbox+apikey", [...MAILBOX_PERMISSIONS, "sysApiKeyCreate", "sysApiKeyGet", "sysApiKeyDestroy"]);
await admin.call("x:Account/set", { accountId: adminId, update: { [spikeAId]: { roles: { "@type": "Custom", roleIds: { [selfKeyRole]: true } } } } });
const selfKey = await spikeA.call("x:ApiKey/set", { accountId: spikeAId, create: { k: { description: "self-minted", expiresAt: isoInDays(1), permissions: { "@type": "Replace", permissions: toFlagSet(MAILBOX_PERMISSIONS.filter((p) => p !== "emailSend" && !p.startsWith("jmapEmailSubmission") && !p.startsWith("sys"))) } } } }).then((r) => r.created?.k?.secret, (e) => `ERR ${e.type}`);
show("mailbox (password) mints its own scoped API key when its role has sysApiKeyCreate", selfKey?.startsWith("ERR") ? selfKey : `ok, key length ${selfKey.length}; works for JMAP: ${await bearer(selfKey).session().then(() => "yes", () => "no")}`);
await admin.call("x:Account/set", { accountId: adminId, update: { [spikeAId]: { roles: { "@type": "Custom", roleIds: { [mailboxRole]: true } } } } });

// ------------------------------------------------------------------------------------------------ Q-03 / Q-06 / Q-19
section("Q-03: encryption at rest (OpenPGP) on a fresh mailbox created through the provisioning key");
const mkAcc = async (name) => {
  const r = await prov.call("x:Account/set", { accountId: provId, create: { a: { "@type": "User", name, domainId: betaDomain, roles: { "@type": "Custom", roleIds: { [mailboxRole]: true } }, credentials: { 0: { "@type": "Password", secret: mbPassword } } } } });
  created.accounts.push(r.created.a.id);
  return r.created.a.id;
};
const encId = await mkAcc("spike-enc");
const ctlId = await mkAcc("spike-ctl");
const enc = mailbox("spike-enc@beta.test");
const ctl = mailbox("spike-ctl@beta.test");
const settings = (pk, extra = {}) => ({ "@type": "Enabled", publicKey: pk, headerProtection: "noConfidentiality", encryptOnAppend: true, allowSpamTraining: false, ...extra });
const gen = async (label) => {
  const k = await openpgp.generateKey({ type: "curve25519", userIDs: [{ email: "spike-enc@beta.test" }], format: "armored" });
  writeFileSync(path.join(tmp, `${label}.private.asc`), k.privateKey);
  return k;
};
const key1 = await gen("key1");
const reg1 = await enc.call("x:PublicKey/set", { accountId: encId, create: { k: { key: key1.publicKey, description: "spike key 1" } } }, MGMT_USING);
show("x:PublicKey/set (by the mailbox's own credential) response", reg1);
const pk1 = reg1.created.k.id;
show("x:PublicKey/get (server-parsed attributes)", (await enc.call("x:PublicKey/get", { accountId: encId, ids: [pk1] }, MGMT_USING)).list.map((k) => ({ ...k, key: "<armored>" })));
show("x:AccountSettings/set encryptionAtRest (by the mailbox itself)", await enc.call("x:AccountSettings/set", { accountId: encId, update: { singleton: { encryptionAtRest: settings(pk1) } } }, MGMT_USING));
show("x:AccountSettings/get", (await enc.call("x:AccountSettings/get", { accountId: encId, ids: ["singleton"] }, MGMT_USING)).list[0].encryptionAtRest);
await attempt("variant: x:AccountSettings/set by a credential WITHOUT sysAccountSettingsUpdate (provisioning key on spike-enc)", () => prov.call("x:AccountSettings/set", { accountId: encId, update: { singleton: { encryptionAtRest: { "@type": "Disabled" } } } }));

note("F-06 ordering: can a mailbox be created with at-rest ALREADY enabled, using only the provisioning key?");
{
  const atomicKey = await openpgp.generateKey({ type: "curve25519", userIDs: [{ email: "spike-atomic@beta.test" }], format: "armored" });
  const ownReg = await prov.call("x:PublicKey/set", { accountId: provId, create: { k: { key: atomicKey.publicKey, description: "registered by the provisioner in its own account" } } });
  show("provisioning key registers a public key (in its OWN account)", ownReg);
  const atomic = await prov.call("x:Account/set", { accountId: provId, create: { a: { "@type": "User", name: "spike-atomic", domainId: betaDomain, roles: { "@type": "Custom", roleIds: { [mailboxRole]: true } }, credentials: { 0: { "@type": "Password", secret: mbPassword } }, encryptionAtRest: settings(ownReg.created.k.id) } } });
  show("create mailbox whose encryptionAtRest references that key", atomic, 500);
  await admin.call("x:PublicKey/set", { accountId: provId, destroy: [ownReg.created.k.id] });
}

const rnd = (n) => Array.from({ length: n }, () => Math.random().toString(36).slice(2, 10)).join(" ");
const stamp = Date.now().toString(36);
const markers = { encSmall: `ZXQES${stamp}`, ctlSmall: `ZXQCS${stamp}`, encBig: `ZXQEB${stamp}`, ctlBig: `ZXQCB${stamp}` };
await inbound("spike-enc@beta.test", "spike subject visible", `Short body with the word ${markers.encSmall} inside.`);
await inbound("spike-ctl@beta.test", "spike subject visible", `Short body with the word ${markers.ctlSmall} inside.`);
await inbound("spike-enc@beta.test", "spike big message", `${rnd(1500)}\n${markers.encBig}\n${rnd(300)}`);
await inbound("spike-ctl@beta.test", "spike big message", `${rnd(1500)}\n${markers.ctlBig}\n${rnd(300)}`);
await sleep(6000);

async function emails(client, accountId) {
  const r = await client.jmap([
    ["Email/query", { accountId, sort: [{ property: "receivedAt", isAscending: true }] }, "q"],
    ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "blobId", "subject", "from", "to", "preview", "hasAttachment", "keywords", "bodyStructure", "textBody", "header:content-type:asText", "size"], fetchTextBodyValues: true, maxBodyValueBytes: 200 }, "g"],
  ], MAIL);
  return r.methodResponses[1][1].list;
}
const rawOf = async (client, accountId, blobId) => (await client.request("GET", `/jmap/download/${accountId}/${blobId}/m.eml?accept=message/rfc822`)).body.toString("utf8");

const encMails = await emails(enc, encId);
const ctlMails = await emails(ctl, ctlId);
const strip = (e) => ({ id: e.id, size: e.size, subject: e.subject, from: e.from?.map((a) => a.email), to: e.to?.map((a) => a.email), preview: e.preview, hasAttachment: e.hasAttachment, keywords: Object.keys(e.keywords), contentType: e["header:content-type:asText"]?.replace(/\s+/g, " "), textBodyParts: e.textBody?.length, bodyStructure: shapeOf(e.bodyStructure) });
function shapeOf(p) {
  return p ? { type: p.type, name: p.name, disposition: p.disposition, size: p.size, subParts: p.subParts?.map(shapeOf) } : null;
}
show("ENCRYPTED mailbox, small message, JMAP Email/get", strip(encMails[0]), 1500);
show("CONTROL mailbox, same message, JMAP Email/get", strip(ctlMails[0]), 1500);
const rawEnc = await rawOf(enc, encId, encMails[0].blobId);
const hdrs = rawEnc.split(/\r?\n\r?\n/)[0].split(/\r?\n(?=\S)/).map((h) => h.split(":")[0]);
show("raw RFC822 of the encrypted message: header names (plaintext to the server)", hdrs);
show("raw RFC822 Subject/From/To/Date headers", rawEnc.split(/\r?\n/).filter((l) => /^(Subject|From|To|Date|Message-ID|Content-Type|MIME-Version):/i.test(l)));
const bodyPart = rawEnc.slice(rawEnc.indexOf("--=_"));
show("raw body outline (base64 collapsed)", bodyPart.replace(/[A-Za-z0-9+/=]{40,}/g, "<b64>").replace(/\r?\n/g, " | ").slice(0, 600));
show("raw contains marker in plaintext", rawEnc.includes(markers.encSmall));
const armored = rawEnc.match(/-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/)[0];
const msg1 = await openpgp.readMessage({ armoredMessage: armored });
const priv1 = await openpgp.readPrivateKey({ armoredKey: key1.privateKey });
const dec = await openpgp.decrypt({ message: msg1, decryptionKeys: priv1 });
show("OpenPGP.js decrypt with the registered key: ok; plaintext has marker", dec.data.includes(markers.encSmall));
show("decrypted inner header block", dec.data.split(/\r?\n/).slice(0, 12));
const keyId1 = msg1.getEncryptionKeyIDs().map((k) => k.toHex());

note("rotation: register a second key, switch, deliver again; old mail must stay in its old form");
const key2 = await gen("key2");
const reg2 = await enc.call("x:PublicKey/set", { accountId: encId, create: { k: { key: key2.publicKey, description: "spike key 2" } } }, MGMT_USING);
const pk2 = reg2.created.k.id;
await enc.call("x:AccountSettings/set", { accountId: encId, update: { singleton: { encryptionAtRest: settings(pk2) } } }, MGMT_USING);
await inbound("spike-enc@beta.test", "spike after rotation", "message after rotation");
await sleep(3000);
const afterRot = await emails(enc, encId);
const forms = [];
for (const e of afterRot) {
  const raw = await rawOf(enc, encId, e.blobId);
  const m = raw.match(/-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/);
  forms.push({ subject: e.subject, encrypted: Boolean(m), recipientKeyIds: m ? (await openpgp.readMessage({ armoredMessage: m[0] })).getEncryptionKeyIDs().map((k) => k.toHex()) : null });
}
show("key ids: key1 / key2", { key1: keyId1, key2: (await openpgp.readMessage({ armoredMessage: (await openpgp.encrypt({ message: await openpgp.createMessage({ text: "x" }), encryptionKeys: await openpgp.readKey({ armoredKey: key2.publicKey }) })) })).getEncryptionKeyIDs().map((k) => k.toHex()) });
show("messages after rotation (old mail keeps key1, new mail uses key2)", forms, 1200);
show("destroy the retired key1 object while old mail still exists", await enc.call("x:PublicKey/set", { accountId: encId, destroy: [pk1] }, MGMT_USING));
show("old mail still returned (Email/get after key1 object removed)", (await emails(enc, encId)).map((e) => ({ subject: e.subject, type: e.bodyStructure.type })));

note("Email/import and Email/set (client-side writes) with encryptOnAppend=true");
const mbs = (await enc.call("Mailbox/get", { accountId: encId, ids: null }, MAIL)).list;
const inbox = mbs.find((m) => m.role === "inbox").id;
const draftsBox = mbs.find((m) => m.role === "drafts")?.id ?? inbox;
const upload = async (text) => JSON.parse((await enc.request("POST", `/jmap/upload/${encId}/`, { headers: { "content-type": "message/rfc822" }, body: text })).body.toString("utf8")).blobId;
const mkRaw = (subj, body) => `From: spike-enc@beta.test\r\nTo: spike-enc@beta.test\r\nSubject: ${subj}\r\nMessage-ID: <${subj.replace(/\W/g, "")}@x.test>\r\nDate: Sat, 12 Dec 2026 12:00:00 +0000\r\nContent-Type: text/plain\r\n\r\n${body}\r\n`;
const impMarker = `ZXQIM${stamp}`;
const imp = await enc.call("Email/import", { accountId: encId, emails: { plain: { blobId: await upload(mkRaw("imported plain", impMarker)), mailboxIds: { [inbox]: true }, keywords: {} }, draft: { blobId: await upload(mkRaw("imported draft", impMarker)), mailboxIds: { [draftsBox]: true }, keywords: { $draft: true } } } }, MAIL);
const setC = await enc.call("Email/set", { accountId: encId, create: { sd: { mailboxIds: { [draftsBox]: true }, keywords: { $draft: true }, from: [{ email: "spike-enc@beta.test" }], to: [{ email: "x@y.test" }], subject: "set draft", bodyStructure: { type: "text/plain", partId: "p" }, bodyValues: { p: { value: impMarker } } }, sn: { mailboxIds: { [inbox]: true }, from: [{ email: "spike-enc@beta.test" }], to: [{ email: "x@y.test" }], subject: "set non-draft", bodyStructure: { type: "text/plain", partId: "p" }, bodyValues: { p: { value: impMarker } } } } }, MAIL);
const formOf = async (id) => {
  const g = await enc.call("Email/get", { accountId: encId, ids: [id], properties: ["blobId"] }, MAIL);
  const raw = await rawOf(enc, encId, g.list[0].blobId);
  return raw.includes(impMarker) ? "PLAINTEXT (marker visible in stored message)" : "encrypted (multipart/encrypted)";
};
show("Email/import, no keyword", await formOf(imp.created.plain.id));
show("Email/import, $draft", await formOf(imp.created.draft.id));
show("Email/set create, $draft", await formOf(setC.created.sd.id));
show("Email/set create, no $draft (created straight into Inbox)", setC.created?.sn ? await formOf(setC.created.sn.id) : `not created: ${compact(setC.notCreated)}`);

section("Q-06 / Q-19: derived data for the encrypted mailbox vs an unencrypted control (same messages)");
note("(i) JMAP preview");
show("encrypted small", encMails[0].preview);
show("control small", ctlMails[0].preview);
const encBig = encMails.find((e) => e.subject === "spike big message");
const ctlBig = ctlMails.find((e) => e.subject === "spike big message");
show("encrypted big preview", encBig?.preview);
show("control big preview", (ctlBig?.preview ?? "").slice(0, 60) + "...");
note("(ii) Email/query body/text filters with the unique marker (after indexing had 6s+)");
const q = async (client, accountId, filter) => (await client.call("Email/query", { accountId, filter }, MAIL)).ids.length;
for (const [label, c, id, m] of [["encrypted small", enc, encId, markers.encSmall], ["control small", ctl, ctlId, markers.ctlSmall], ["encrypted big", enc, encId, markers.encBig], ["control big", ctl, ctlId, markers.ctlBig]]) {
  console.log(`  ${label.padEnd(16)} text:${await q(c, id, { text: m })}  body:${await q(c, id, { body: m })}  subject(visible|big):${await q(c, id, { subject: label.includes("small") ? "visible" : "big" })}`);
}
const singleWord = await q(enc, encId, { body: "Short" });
show("encrypted: body search for the plain word 'Short' (present in the small message)", singleWord);
note("SearchSnippet/get (only if the account is allowed to call it; the mailbox role omits jmapSearchSnippetGet per F-05)");
const snippetRole = await createRole("spike:mailbox+snippet", [...MAILBOX_PERMISSIONS, "jmapSearchSnippetGet"]);
for (const id of [encId, ctlId]) await admin.call("x:Account/set", { accountId: adminId, update: { [id]: { roles: { "@type": "Custom", roleIds: { [snippetRole]: true } } } } });
for (const [label, c, id, m, e] of [["encrypted", enc, encId, markers.encSmall, encMails[0]], ["control", ctl, ctlId, markers.ctlSmall, ctlMails[0]]]) {
  const r = await c.jmap([["SearchSnippet/get", { accountId: id, filter: { text: m }, emailIds: [e.id] }, "s"]], [...MAIL, "urn:ietf:params:jmap:mail"]).then((x) => x.methodResponses[0], (er) => ["error", er.message]);
  show(`SearchSnippet/get ${label}`, r, 500);
}
for (const id of [encId, ctlId]) await admin.call("x:Account/set", { accountId: adminId, update: { [id]: { roles: { "@type": "Custom", roleIds: { [mailboxRole]: true } } } } });

note("(iii) raw data volume and logs: count of files that contain each marker in plaintext");
function grepVolume(label) {
  const results = {};
  for (const [name, m] of Object.entries(markers)) {
    const r = spawnSync(dockerBinary(), ["run", "--rm", "--entrypoint", "sh", "-v", "private-mail_stalwart-data:/d:ro", "stalwartlabs/stalwart:v1.2.4", "-c", `grep -rcaF '${m}' /d | grep -v ':0$' || true`], { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
    results[name] = (r.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).map((l) => l.replace(/^\/d\//, ""));
  }
  const logs = compose(["logs", "--no-color", "--no-log-prefix", "stalwart"]).stdout.toString("utf8");
  results.inContainerLog = Object.entries(markers).filter(([, m]) => logs.includes(m)).map(([k]) => k);
  show(`volume grep ${label} (file:matches per marker; empty = not found in plaintext)`, results, 1500);
  return results;
}
const before = grepVolume("right after delivery (RocksDB write-ahead log)");
{
  // Where is the plaintext hit? Look at the 1800 bytes before the encrypted mailbox's marker: the stored mailbox copy
  // starts with a Delivered-To header (added at ingestion); a copy without it is the pre-delivery message as queued.
  const script = `f=$(grep -rlaF '${markers.encSmall}' /d | head -1); [ -n "$f" ] || { echo no-hit; exit 0; }; off=$(grep -aobF '${markers.encSmall}' $f | head -1 | cut -d: -f1); start=$((off>1800?off-1800:0)); dd if=$f bs=1 skip=$start count=1800 2>/dev/null > /tmp/w; if grep -aqF 'Delivered-To: spike-enc' /tmp/w; then echo 'window before the hit contains Delivered-To (mailbox copy)'; else echo 'window before the hit has NO Delivered-To header: this is the pre-delivery copy as received/queued, not the stored mailbox copy'; fi`;
  const r = spawnSync(dockerBinary(), ["run", "--rm", "--entrypoint", "sh", "-v", "private-mail_stalwart-data:/d:ro", "stalwartlabs/stalwart:v1.2.4", "-c", script], { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  show("origin of the plaintext hit for the ENCRYPTED mailbox", (r.stdout ?? "").trim());
}
compose(["restart", "stalwart"]);
await waitFor("restart", async () => (await admin.request("GET", "/healthz/live")).status === 200, { timeoutMs: 90000 });
await sleep(2000);
const after = grepVolume("after server restart (memtable flushed to SST/blob files)");
note("store maintenance: purge data/blob stores and accounts, restart, grep again (does the plaintext residue go away?)");
for (const maintenanceType of ["purgeData", "purgeBlob", "purgeAccounts"]) {
  await admin.call("x:Task/set", { accountId: adminId, create: { t: { "@type": "StoreMaintenance", maintenanceType } } });
}
await sleep(8000);
compose(["restart", "stalwart"]);
await waitFor("restart", async () => (await admin.request("GET", "/healthz/live")).status === 200, { timeoutMs: 90000 });
await sleep(2000);
const afterPurge = grepVolume("after purgeData+purgeBlob+purgeAccounts tasks and a restart");
void before; void after; void afterPurge;

note("(Q-19) spam training: explicit 'not junk' marking on both mailboxes");
const trainBefore = (await admin.call("x:SpamTrainingSample/query", { accountId: adminId })).ids.length;
for (const [c, id] of [[enc, encId], [ctl, ctlId]]) {
  const first = (await c.call("Email/query", { accountId: id }, MAIL)).ids[0];
  await c.call("Email/set", { accountId: id, update: { [first]: { "keywords/$junk": null, "keywords/$notjunk": true } } }, MAIL);
}
await sleep(3000);
const samples = (await admin.call("x:SpamTrainingSample/get", { accountId: adminId, ids: (await admin.call("x:SpamTrainingSample/query", { accountId: adminId })).ids })).list;
show("training samples before", trainBefore);
show("training samples after (accountId -> which mailbox)", samples.map((s) => ({ account: s.accountId === ctlId ? "control" : s.accountId === encId ? "ENCRYPTED" : s.accountId, isSpam: s.isSpam, subject: s.subject, from: s.from })));
show("x:SpamClassifier (model, auto-learn flags)", (await admin.call("x:SpamClassifier/get", { accountId: adminId, ids: ["singleton"] })).list[0], 600);
show("x:Encryption (gateway/at-rest globals)", (await admin.call("x:Encryption/get", { accountId: adminId, ids: ["singleton"] })).list[0], 700);
show("x:Search indexEmailFields", (await admin.call("x:Search/get", { accountId: adminId, ids: ["singleton"] })).list[0].indexEmailFields);

// ------------------------------------------------------------------------------------------------ outbound containment
section("Q-13: outbound containment evidence");
show("x:MtaOutboundStrategy route", (await admin.call("x:MtaOutboundStrategy/get", { accountId: adminId, ids: ["singleton"] })).list[0].route);
show("x:MtaRoute objects", (await admin.call("x:MtaRoute/get", { accountId: adminId, ids: null })).list.map((r) => ({ name: r.name, type: r["@type"], host: r.host, port: r.port })));
const extToken = `egress-${stamp}`;
const sub = nodemailer.createTransport({ host: "127.0.0.1", port: 2587, secure: false, requireTLS: true, auth: { user: "alice@alpha.test", pass: mbPassword }, tls: { ca } });
await sub.sendMail({ from: "alice@alpha.test", to: "someone@example.com", subject: extToken, text: "egress probe" });
await sleep(3000);
const sink = await (await fetch(`http://127.0.0.1:18025/api/v1/search?query=${encodeURIComponent(`subject:"${extToken}"`)}`)).json();
show("Mailpit search for the probe", sink.messages.map((m) => ({ to: m.To.map((t) => t.Address), from: m.From.Address })));
show("Stalwart outbound queue length", (await admin.call("x:QueuedMessage/query", { accountId: adminId })).ids.length);
const log = compose(["logs", "--no-color", "--no-log-prefix", "--since", "2m", "stalwart"]).stdout.toString("utf8").split(/\r?\n/);
show("log: delivery events for the probe", log.filter((l) => l.includes("delivery.delivered") && l.includes("someone@example.com")).map((l) => l.replace(/^\S+\s+/, "").replace(/queueId = \d+, /, "").slice(0, 260)));
show("log: MX lookups / null-MX / DNS delivery events in the last 2 minutes", log.filter((l) => /delivery\.(mx|null-mx|dns)|mx-lookup/i.test(l)).length);
const conns = compose(["exec", "-T", "stalwart", "sh", "-c", "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk 'NR>1 && $4==\"01\"{print $3}' | sort | uniq -c | head"], { allowFail: true }).stdout.toString("utf8").trim();
show("established outbound sockets from the stalwart container, by remote hex ip:port (raw)", conns || "none");

// ------------------------------------------------------------------------------------------------ cleanup
section("cleanup");
for (const id of created.accounts) await admin.call("x:Account/set", { accountId: adminId, destroy: [id] }).catch(() => undefined);
await cleanupLeftovers();
console.log("spike accounts, roles and domain removed; temp key directory deleted on exit");
