// Integration tests: the local admin CLI operations (aliases-apply, catch-all, key-audit, repair-mailbox) against
// the real local Stalwart + Neon dev DB. Skipped loudly when the stack or the dev secrets are missing. Everything created
// here is prefixed `p3cli-` and removed afterwards. Uses the admin credential (never the Worker's key) like the CLI does.
import "./helpers/dev-env.js";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray, like } from "drizzle-orm";
import { createDb, schema } from "@pm/database";
import { createAdminUser, createKeyring } from "@pm/auth";
import {
  StalwartAdminClient,
  createAlias,
  createDomain,
  createMailbox,
  createTransport,
  unwrapMailboxKey,
  type MailContext,
} from "../../packages/mail/src/index.js";
import { AdminStalwart } from "../../scripts/lib/stalwart-admin.js";
import { OpsError, applyAliases, auditKeys, repairMailbox, setCatchAll, type OpsContext } from "../../scripts/lib/mail-ops.js";
import { pinnedFetch } from "./helpers/pinned-fetch.js";
import { destroyP3CliObjects } from "./helpers/stalwart-admin-cleanup.js";
import { ALICE, JMAP_URL, ROOT, SMTP_HOST, SMTP_SUBMISSION_PORT, checkAvailability, poll, type StalwartEnv } from "./helpers/stalwart.js";

const availability = await checkAvailability();
const DATABASE_URL = process.env["DATABASE_URL"];
const SESSION_SECRET = process.env["SESSION_SECRET"];
const CREDENTIAL_WRAP_KEY = process.env["CREDENTIAL_WRAP_KEY"];
const PROVISIONING_KEY = process.env["STALWART_PROVISIONING_API_KEY"];
const ready = Boolean(availability.available && DATABASE_URL && SESSION_SECRET && CREDENTIAL_WRAP_KEY && PROVISIONING_KEY);
if (!ready) {
  console.warn(`[admin-cli.test] SKIPPED: ${availability.available ? "DATABASE_URL, SESSION_SECRET, CREDENTIAL_WRAP_KEY or STALWART_PROVISIONING_API_KEY missing" : availability.reason}`);
}
const stalwartEnv = availability.env as StalwartEnv;
const RUN = randomBytes(3).toString("hex");
const DOMAIN = `p3cli-${RUN}.test`;

type Json = Record<string, unknown>;

describe.skipIf(!ready)("admin CLI operations (Stalwart + Neon dev)", () => {
  const db = createDb(DATABASE_URL ?? "postgresql://unused");
  const { users, domains } = schema;
  const fetchImpl = pinnedFetch(stalwartEnv?.ca);
  const userIds: string[] = [];
  let userId = "";
  let mail: MailContext;
  let ops: OpsContext;
  let stalwart: AdminStalwart;
  const logs: string[] = [];
  let domainId = "";
  let mailboxA = { id: "", address: "" };
  const transport = createTransport({ baseUrl: JMAP_URL, fetch: fetchImpl });

  async function asMailbox(key: string, subject: string): Promise<number> {
    const auth = `Bearer ${key}`;
    const session = await transport.session(auth);
    const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"] as string;
    const res = await transport.jmap(auth, [["Email/query", { accountId, filter: { subject }, limit: 5 }, "q"]], ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]);
    return ((res[0]?.[1]["ids"] ?? []) as string[]).length;
  }

  /** Sends from the dev test mailbox through authenticated submission (2587). Rejects when the recipient is unknown. */
  function submit(to: string, subject: string): Promise<unknown> {
    return nodemailer
      .createTransport({
        host: SMTP_HOST,
        port: SMTP_SUBMISSION_PORT,
        secure: false,
        requireTLS: true,
        auth: { user: ALICE, pass: stalwartEnv.mailboxPassword },
        tls: { ca: stalwartEnv.ca },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
      })
      .sendMail({ from: ALICE, to, subject, text: `body ${subject}` });
  }

  async function arrives(to: string, subject: string, key: string): Promise<boolean> {
    await submit(to, subject);
    return Boolean(await poll(async () => (await asMailbox(key, subject)) > 0, { timeoutMs: 20_000 }));
  }

  beforeAll(async () => {
    const login = `${RUN}-cli@test.invalid`;
    userId = (await createAdminUser(db, { login, password: `Pw-${RUN}-${randomBytes(6).toString("hex")}` })).id;
    userIds.push(userId);
    const keyring = await createKeyring(CREDENTIAL_WRAP_KEY as string);
    const roleId = process.env["STALWART_MAILBOX_ROLE_ID"];
    mail = {
      db,
      keyring,
      sessionSecret: SESSION_SECRET as string,
      now: () => new Date(),
      admin: new StalwartAdminClient({ baseUrl: JMAP_URL, apiKey: PROVISIONING_KEY as string, fetch: fetchImpl, ...(roleId ? { mailboxRoleId: roleId } : {}) }),
      stalwartUrl: JMAP_URL,
      fetch: fetchImpl,
    };
    stalwart = new AdminStalwart({ baseUrl: JMAP_URL, user: "admin@alpha.test", password: stalwartEnv.adminPassword, fetch: fetchImpl });
    ops = { db, stalwart, keyring, log: (l) => logs.push(l) };
    domainId = (await createDomain(mail, userId, DOMAIN)).domain.id;
    const a = (await createMailbox(mail, userId, { localPart: `p3cli-a-${RUN}`, domainId })).mailbox;
    mailboxA = { id: a.id, address: a.address };
    expect(a.provisionStatus).toBe("active");
  });

  afterAll(async () => {
    await destroyP3CliObjects(stalwartEnv).catch(() => undefined);
    if (userIds.length > 0) await db.delete(users).where(inArray(users.id, userIds)); // cascades mailboxes, aliases, credentials
    await db.delete(domains).where(like(domains.name, `p3cli-${RUN}%`));
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("aliases-apply", () => {
    const alias = () => `hello@${DOMAIN}`;
    const only = { dryRun: false, onlyDomains: [DOMAIN] };
    let key = "";

    it("a pending alias is not deliverable; a dry run changes nothing", async () => {
      key = await unwrapMailboxKey(mail, mailboxA.id);
      const created = await createAlias(mail, userId, { localPart: "hello", domainId, mailboxId: mailboxA.id });
      expect(created.alias.provisionStatus).toBe("pending");
      await expect(submit(alias(), `p3cli pre ${RUN}`)).rejects.toThrow(); // unknown recipient: rejected at RCPT

      const dry = await applyAliases(ops, { ...only, dryRun: true });
      expect(dry.applied).toEqual([alias()]);
      const [row] = await db.select().from(schema.aliases).where(eq(schema.aliases.address, alias()));
      expect(row?.provisionStatus).toBe("pending");
      await expect(submit(alias(), `p3cli dry ${RUN}`)).rejects.toThrow();
    });

    it("applies the alias: marked active and a message to the alias arrives in the mailbox", async () => {
      const r = await applyAliases(ops, only);
      expect(r).toMatchObject({ applied: [alias()], failed: [], skipped: [] });
      const [row] = await db.select().from(schema.aliases).where(eq(schema.aliases.address, alias()));
      expect(row?.provisionStatus).toBe("active");
      expect(await arrives(alias(), `p3cli alias ${RUN}`, key)).toBe(true);
    });

    it("is idempotent: nothing pending the second time; an alias already on the account is just marked active", async () => {
      expect(await applyAliases(ops, only)).toMatchObject({ applied: [], alreadyPresent: [], failed: [] });
      await db.update(schema.aliases).set({ provisionStatus: "pending" }).where(eq(schema.aliases.address, alias()));
      const again = await applyAliases(ops, only);
      expect(again).toMatchObject({ applied: [], alreadyPresent: [alias()], failed: [] });
      const [row] = await db.select().from(schema.aliases).where(eq(schema.aliases.address, alias()));
      expect(row?.provisionStatus).toBe("active");
      // The account carries the alias exactly once.
      const [m] = await db.select().from(schema.mailboxes).where(eq(schema.mailboxes.id, mailboxA.id));
      const account = await stalwart.getAccount(m?.stalwartAccountId as string);
      expect(Object.values((account?.["aliases"] ?? {}) as Json).filter((x) => (x as Json)["name"] === "hello")).toHaveLength(1);
    });

    it("skips an alias whose mailbox is not active instead of failing it", async () => {
      await db.insert(schema.aliases).values({ domainId, address: `later@${DOMAIN}`, targetMailboxId: mailboxA.id, idempotencyKey: `test:${RUN}:later` });
      await db.update(schema.mailboxes).set({ provisionStatus: "failed" }).where(eq(schema.mailboxes.id, mailboxA.id));
      const r = await applyAliases(ops, only);
      expect(r.skipped.map((s) => s.address)).toEqual([`later@${DOMAIN}`]);
      await db.update(schema.mailboxes).set({ provisionStatus: "active" }).where(eq(schema.mailboxes.id, mailboxA.id));
      expect(await applyAliases(ops, only)).toMatchObject({ applied: [`later@${DOMAIN}`], failed: [] });
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("catch-all", () => {
    const catchAll = `*@${DOMAIN}`;
    const stranger = `nobody-${RUN}@${DOMAIN}`;
    let key = "";

    it("stays off by default: the `*` alias is recorded as applied-but-disabled and unknown addresses bounce", async () => {
      key = await unwrapMailboxKey(mail, mailboxA.id);
      await createAlias(mail, userId, { localPart: "*", domainId, mailboxId: mailboxA.id });
      const r = await applyAliases(ops, { dryRun: false, onlyDomains: [DOMAIN] });
      expect(r.keptDisabled).toEqual([catchAll]);
      const [row] = await db.select().from(schema.aliases).where(eq(schema.aliases.address, catchAll));
      expect(row).toMatchObject({ provisionStatus: "active", disabled: true });
      await expect(submit(stranger, `p3cli ca-off ${RUN}`)).rejects.toThrow();
    });

    it("on: Neon + Stalwart updated, unknown addresses now arrive in the target mailbox", async () => {
      await setCatchAll(ops, DOMAIN.toUpperCase(), "on");
      const [d] = await db.select().from(domains).where(eq(domains.id, domainId));
      expect(d?.catchAllEnabled).toBe(true);
      const remote = (await stalwart.listDomains()).find((x) => x.name === DOMAIN);
      expect(remote?.catchAllAddress).toBe(mailboxA.address);
      const [row] = await db.select().from(schema.aliases).where(eq(schema.aliases.address, catchAll));
      expect(row).toMatchObject({ provisionStatus: "active", disabled: false });
      expect(await arrives(stranger, `p3cli ca-on ${RUN}`, key)).toBe(true);
    });

    it("off: Neon + Stalwart reverted and unknown addresses bounce again", async () => {
      await setCatchAll(ops, DOMAIN, "off");
      const [d] = await db.select().from(domains).where(eq(domains.id, domainId));
      expect(d?.catchAllEnabled).toBe(false);
      expect((await stalwart.listDomains()).find((x) => x.name === DOMAIN)?.catchAllAddress).toBeNull();
      const [row] = await db.select().from(schema.aliases).where(eq(schema.aliases.address, catchAll));
      expect(row?.disabled).toBe(true);
      await expect(submit(stranger, `p3cli ca-off2 ${RUN}`)).rejects.toThrow();
    });

    it("rejects an unknown domain, and `on` without a catch-all alias", async () => {
      await expect(setCatchAll(ops, `p3cli-unknown-${RUN}.test`, "on")).rejects.toBeInstanceOf(OpsError);
      await db.delete(schema.aliases).where(eq(schema.aliases.address, catchAll));
      await expect(setCatchAll(ops, DOMAIN, "on")).rejects.toThrow(/no catch-all alias/);
    });

    it("the CLI refuses `on` without --yes (before touching any credential)", () => {
      const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/admin-mail.ts", "catch-all", DOMAIN, "on"], { cwd: ROOT, encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("--yes");
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("key-audit", () => {
    it("lists the provisioner's keys with metadata only, flags a decoy, and revokes only the unexpected one", async () => {
      logs.length = 0;
      const first = await auditKeys(ops, { revokeUnexpected: false });
      expect(first.keys.length).toBeGreaterThanOrEqual(1);
      expect(first.identifiedBy).toBe("description");
      const current = first.keys.find((k) => k.current);
      expect(current?.expiresAt).not.toBeNull();
      expect(first.unexpected).toEqual([]);

      // Plant a decoy key on the provisioner account (admin credential) and audit again.
      const created = await stalwart.callFor("x:ApiKey/set", first.accountId, {
        create: { k: { description: `p3cli decoy ${RUN}`, permissions: { "@type": "Inherit" } } },
      });
      const decoyId = ((created["created"] as Json | undefined)?.["k"] as Json | undefined)?.["id"] as string;
      expect(decoyId).toBeTruthy();
      logs.length = 0;
      const second = await auditKeys(ops, { revokeUnexpected: false });
      expect(second.unexpected.map((k) => k.id)).toEqual([decoyId]);
      expect(second.unexpected[0]?.flags).toContain("no expiry");
      expect(second.keys.find((k) => k.current)?.id).toBe(current?.id);
      const printed = logs.join("\n");
      expect(printed).toContain(decoyId);
      expect(printed).not.toContain("API_");

      const third = await auditKeys(ops, { revokeUnexpected: true });
      expect(third.revoked).toEqual([decoyId]);
      const after = await stalwart.listApiKeys(first.accountId);
      expect(after.map((k) => k.id)).toEqual([current?.id]);
    });

    it("refuses to revoke when the current key cannot be identified", async () => {
      await expect(auditKeys(ops, { revokeUnexpected: true, currentKeyId: "zzzzzz" })).rejects.toThrow(/Refusing to revoke/);
      expect((await stalwart.listApiKeys((await auditKeys(ops, { revokeUnexpected: false })).accountId)).length).toBeGreaterThanOrEqual(1);
    });

    it("the CLI prints the audit and never a secret", () => {
      const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/admin-mail.ts", "key-audit"], { cwd: ROOT, encoding: "utf8" });
      expect([0, 3], r.stderr).toContain(r.status);
      const count = /API keys: (\d+)/.exec(r.stdout);
      expect(Number(count?.[1])).toBeGreaterThanOrEqual(1);
      expect(r.stdout).toContain("expires:");
      expect(r.stdout + r.stderr).not.toContain("API_");
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  describe("repair-mailbox", () => {
    let repaired = { id: "", address: "", oldKey: "", stalwartId: "" };

    it("refuses a healthy mailbox (active with a stored key) unless forced", async () => {
      await expect(repairMailbox(ops, mailboxA.address)).rejects.toThrow(/nothing to repair/);
      await expect(repairMailbox(ops, `ghost-${RUN}@${DOMAIN}`)).rejects.toBeInstanceOf(OpsError);
    });

    it("restores JMAP access for an account that exists but has no stored key", async () => {
      const b = (await createMailbox(mail, userId, { localPart: `p3cli-b-${RUN}`, domainId })).mailbox;
      const [row] = await db.select().from(schema.mailboxes).where(eq(schema.mailboxes.id, b.id));
      const oldKey = await unwrapMailboxKey(mail, b.id);
      expect(await asMailbox(oldKey, "x")).toBe(0); // the old key works
      // Deliberately key-less, as after a failed storage step: no credential row, status failed.
      await db.delete(schema.credentials).where(eq(schema.credentials.mailboxId, b.id));
      await db.update(schema.mailboxes).set({ provisionStatus: "failed" }).where(eq(schema.mailboxes.id, b.id));
      await expect(unwrapMailboxKey(mail, b.id)).rejects.toMatchObject({ code: "key_unavailable" });
      repaired = { id: b.id, address: b.address, oldKey, stalwartId: row?.stalwartAccountId as string };

      logs.length = 0;
      await repairMailbox(ops, repaired.address);

      const [after] = await db.select().from(schema.mailboxes).where(eq(schema.mailboxes.id, b.id));
      expect(after).toMatchObject({ provisionStatus: "active", receiveEnabled: true, stalwartAccountId: repaired.stalwartId });
      const newKey = await unwrapMailboxKey(mail, b.id); // wrapped with the Worker's helper and AAD: the Worker can read it
      expect(newKey).not.toBe(oldKey);
      expect(await asMailbox(newKey, "x")).toBe(0); // JMAP works again
      await expect(asMailbox(oldKey, "x")).rejects.toMatchObject({ code: "unauthorized" }); // older keys destroyed
      expect(await stalwart.listApiKeys(repaired.stalwartId)).toHaveLength(1);
      expect(logs.join("\n")).not.toContain(newKey);
      expect(await db.select().from(schema.credentials).where(eq(schema.credentials.mailboxId, b.id))).toHaveLength(1);
    });

    it("the repaired mailbox receives mail (password was discarded, delivery unaffected)", async () => {
      const key = await unwrapMailboxKey(mail, repaired.id);
      expect(await arrives(repaired.address, `p3cli repaired ${RUN}`, key)).toBe(true);
    });

    it("a pending mailbox without an account in Stalwart is refused (create it through the app)", async () => {
      const [row] = await db
        .insert(schema.mailboxes)
        .values({ ownerUserId: userId, domainId, localPart: `p3cli-nope-${RUN}`, provisionStatus: "failed", idempotencyKey: `test:${RUN}:nope` })
        .returning();
      await expect(repairMailbox(ops, `${row?.localPart}@${DOMAIN}`)).rejects.toThrow(/No account exists/);
    });
  });
});
