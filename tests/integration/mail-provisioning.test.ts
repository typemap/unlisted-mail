// Integration tests: StalwartAdminClient + provisionMailbox against the real local Stalwart. No mocks.
// Skipped (with the reason printed) when the stack is not running or not bootstrapped.
import https from "node:https";
import tls from "node:tls";
import nodemailer from "nodemailer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  StalwartAdminClient,
  StalwartError,
  provisionMailbox,
  type FetchLike,
} from "../../packages/mail/src/index.js";
import { destroyP105Objects } from "./helpers/stalwart-admin-cleanup.js";
import {
  JMAP_URL,
  SMTP_HOST,
  SMTP_SUBMISSION_PORT,
  checkAvailability,
  jmapRequest,
  type StalwartEnv,
} from "./helpers/stalwart.js";

const availability = await checkAvailability();
const provisioningKey = process.env["STALWART_PROVISIONING_API_KEY"];
const ready = availability.available && Boolean(provisioningKey);
if (!ready) {
  console.warn(
    `[mail-provisioning.test] SKIPPED: ${availability.available ? "STALWART_PROVISIONING_API_KEY missing (run pnpm infra:bootstrap)" : availability.reason}`,
  );
}
const env = availability.env as StalwartEnv;

/** fetch over node:https that trusts exactly the pinned dev certificate (the Worker uses NODE_EXTRA_CA_CERTS instead). */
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
          headers: init?.headers as Record<string, string>,
          timeout: 20_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0 })),
          );
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      if (typeof init?.body === "string") req.write(init.body);
      req.end();
    });
}

const roleOpt = process.env["STALWART_MAILBOX_ROLE_ID"]
  ? { mailboxRoleId: process.env["STALWART_MAILBOX_ROLE_ID"] }
  : {};
const runId = Date.now().toString(36);
const DOMAIN = "alpha.test";
const QUOTA = 10 * 1024 * 1024;
const directPart = `p105-${runId}-d`; // created directly with createMailboxAccount
const mintedPart = `p105-${runId}-m`; // created through provisionMailbox (needs the mailbox role to allow key minting)
const aliasPart = `p105-${runId}-al`;

/** One IMAPS LOGIN attempt on the published port; returns the tagged reply line. */
function imapLogin(ca: Buffer, user: string, pass: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: "127.0.0.1", port: 2993, ca });
    let data = "";
    let sent = false;
    socket.setTimeout(10_000, () => socket.destroy(new Error("imap timeout")));
    socket.on("data", (d: Buffer) => {
      data += d.toString("utf8");
      if (!sent && /^\* (OK|PREAUTH)/m.test(data)) {
        sent = true;
        socket.write(`a1 LOGIN "${user}" "${pass}"\r\n`);
      } else if (/^a1 (OK|NO|BAD)/m.test(data)) {
        socket.end();
        resolve(data);
      }
    });
    socket.on("error", reject);
  });
}

const randomPassword = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

describe.skipIf(!ready)("Stalwart admin client (create/read only)", () => {
  let admin: StalwartAdminClient;
  let domainId = "";
  let directId = "";

  beforeAll(async () => {
    admin = new StalwartAdminClient({
      baseUrl: JMAP_URL,
      apiKey: provisioningKey as string,
      fetch: pinnedFetch(env.ca),
      ...roleOpt,
    });
    domainId = (await admin.findDomainByName(DOMAIN))?.id as string;
  });

  afterAll(async () => {
    if (ready) await destroyP105Objects(env);
  });

  it("finds an existing domain and returns null for an unknown one", async () => {
    expect(domainId).toBeTruthy();
    expect(await admin.findDomainByName("nope-does-not-exist.test")).toBeNull();
  });

  it("creates a mailbox account with quota and alias, then finds it and reads usage", async () => {
    const created = await admin.createMailboxAccount({
      localPart: directPart,
      domainId,
      password: randomPassword(),
      quotaBytes: QUOTA,
      aliases: [aliasPart],
    });
    directId = created.id;
    expect((await admin.findAccountByName(directPart, domainId))?.id).toBe(directId);
    expect(await admin.findAccountByName(`p105-${runId}-none`, domainId)).toBeNull();
    const usage = await admin.getAccountUsage(directId);
    expect(usage.quotaBytes).toBe(QUOTA);
    expect(usage.usedBytes).toBeGreaterThanOrEqual(0);
  });

  it("rejects a duplicate account name with a typed error", async () => {
    await expect(
      admin.createMailboxAccount({
        localPart: directPart,
        domainId,
        password: randomPassword(),
        quotaBytes: QUOTA,
      }),
    ).rejects.toBeInstanceOf(StalwartError);
  });

  it("provisionMailbox is idempotent for an existing account: returns it without a key", async () => {
    const again = await provisionMailbox(admin, {
      localPart: directPart,
      domain: DOMAIN,
      quotaBytes: QUOTA,
    });
    expect(again).toEqual({ status: "exists", stalwartAccountId: directId });
  });

  it("the provisioning key cannot update credentials of an existing account, nor mint keys for it (the key is create-only)", async () => {
    const auth = `Bearer ${provisioningKey as string}`;
    const session = await jmapRequest(env.ca, auth, "/jmap/session");
    const provId = (session.json["primaryAccounts"] as Record<string, string>)[
      "urn:stalwart:jmap"
    ] as string;
    const call = async (method: string, args: Record<string, unknown>) => {
      const res = await jmapRequest(env.ca, auth, "/jmap/", {
        using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
        methodCalls: [[method, args, "c"]],
      });
      return (res.json["methodResponses"] as [string, Record<string, unknown>, string][])[0] as [
        string,
        Record<string, unknown>,
        string,
      ];
    };

    const upd = await call("x:Account/set", {
      accountId: provId,
      update: {
        [directId]: {
          credentials: { 0: { "@type": "Password", secret: "Attacker-Chosen-Password-123456" } },
        },
      },
    });
    const updFailure =
      upd[0] === "error"
        ? upd[1]
        : (upd[1]["notUpdated"] as Record<string, { type: string }>)[directId];
    expect(updFailure).toMatchObject({ type: "forbidden" });

    for (const target of [
      directId,
      (await admin.findAccountByName("alice", domainId))?.id as string,
    ]) {
      const mint = await call("x:ApiKey/set", {
        accountId: target,
        create: { k: { description: "x", permissions: { "@type": "Inherit" } } },
      });
      expect(mint[0]).toBe("error");
      expect(["forbidden", "accountNotFound"]).toContain(mint[1]["type"]);
    }
  });

  it("the admin client exposes no update, delete or reset methods", () => {
    const names = Object.getOwnPropertyNames(Object.getPrototypeOf(admin) as object);
    expect(
      names.filter((n) => /^(update|delete|destroy|set|remove|reset|disable|enable)/i.test(n)),
    ).toEqual([]);
  });

  it("creates a domain idempotently with DKIM records in the DNS zone text", async () => {
    const name = `p105-${runId}.test`;
    const created = await admin.createDomain(name);
    expect(created.name).toBe(name);
    expect((await admin.createDomain(name)).id).toBe(created.id);
    expect((await admin.findDomainByName(name))?.id).toBe(created.id);
    let zone: string | null = null;
    for (let i = 0; i < 40 && !zone?.includes("_domainkey"); i++) {
      zone = await admin.getDomainDnsZone(created.id);
      if (!zone?.includes("_domainkey")) await new Promise((r) => setTimeout(r, 1500));
    }
    expect(zone).toContain("_domainkey");
  });

  it("fails with typed errors that carry no secrets", async () => {
    await expect(
      provisionMailbox(admin, {
        localPart: "p105-x",
        domain: "does-not-exist.test",
        quotaBytes: QUOTA,
      }),
    ).rejects.toMatchObject({ code: "domain_not_found" });
    await expect(
      provisionMailbox(admin, { localPart: "Bad Local!", domain: DOMAIN, quotaBytes: QUOTA }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    const bad = new StalwartAdminClient({
      baseUrl: JMAP_URL,
      apiKey: "API_definitely-not-valid",
      fetch: pinnedFetch(env.ca),
    });
    const err = await bad.findDomainByName(DOMAIN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StalwartError);
    expect((err as StalwartError).code).toBe("unauthorized");
    expect((err as StalwartError).message).not.toContain("API_definitely");
  });
});

// These need the mailbox role (and the provisioning key that grants it) to carry `sysApiKeyCreate` (the
// mailbox mints its own key). infrastructure/stalwart/common.mjs does not grant it yet, so this block may be skipped.
describe.skipIf(!ready)(
  "provisionMailbox: mailbox mints its own JMAP-only API key",
  () => {
    let admin: StalwartAdminClient;
    let accountId = "";
    let apiKey = "";

    beforeAll(() => {
      admin = new StalwartAdminClient({
        baseUrl: JMAP_URL,
        apiKey: provisioningKey as string,
        fetch: pinnedFetch(env.ca),
        ...roleOpt,
      });
    });

    afterAll(async () => {
      if (ready) await destroyP105Objects(env);
    });

    it("provisions a new mailbox and returns only status, account id and API key", async () => {
      const result = await provisionMailbox(admin, {
        localPart: mintedPart,
        domain: DOMAIN,
        quotaBytes: QUOTA,
      }).catch((e: unknown) => {
        if (e instanceof StalwartError && e.code === "mint_failed") {
          throw new Error(
            `mint failed (jmapType=${String(e.jmapType)}): the mailbox role lacks sysApiKeyCreate in infrastructure bootstrap`,
          );
        }
        throw e;
      });
      expect(result.status).toBe("created");
      if (result.status !== "created") return;
      accountId = result.stalwartAccountId;
      apiKey = result.apiKey;
      expect(apiKey.length).toBeGreaterThanOrEqual(16);
      expect(Object.keys(result).sort()).toEqual(["apiKey", "stalwartAccountId", "status"]);
      const domainId = (await admin.findDomainByName(DOMAIN))?.id as string;
      expect((await admin.findAccountByName(mintedPart, domainId))?.id).toBe(accountId);
    });

    it("a re-run is idempotent and returns no key", async () => {
      expect(apiKey, "depends on the first test minting a key").not.toBe("");
      expect(
        await provisionMailbox(admin, { localPart: mintedPart, domain: DOMAIN, quotaBytes: QUOTA }),
      ).toEqual({ status: "exists", stalwartAccountId: accountId });
    });

    it("the minted API key works for JMAP Mailbox/get on its own account", async () => {
      expect(apiKey, "depends on the first test minting a key").not.toBe("");
      const auth = `Bearer ${apiKey}`;
      const session = await jmapRequest(env.ca, auth, "/jmap/session");
      expect(session.status).toBe(200);
      expect(
        (session.json["primaryAccounts"] as Record<string, string>)["urn:ietf:params:jmap:mail"],
      ).toBe(accountId);
      const res = await jmapRequest(env.ca, auth, "/jmap/", {
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
        methodCalls: [["Mailbox/get", { accountId, ids: null }, "m"]],
      });
      const [name, payload] =
        (
          res.json["methodResponses"] as [string, { list?: { role?: string | null }[] }, string][]
        )[0] ?? [];
      expect(name).toBe("Mailbox/get");
      expect(payload?.list?.some((m) => m.role === "inbox")).toBe(true);
    });

    it("the minted key carries no sysApiKey* rights: it cannot mint another key", async () => {
      expect(apiKey, "depends on the first test minting a key").not.toBe("");
      const res = await jmapRequest(env.ca, `Bearer ${apiKey}`, "/jmap/", {
        using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
        methodCalls: [
          [
            "x:ApiKey/set",
            { accountId, create: { k: { description: "x", permissions: { "@type": "Inherit" } } } },
            "c",
          ],
        ],
      });
      const [name, payload] =
        (res.json["methodResponses"] as [string, Record<string, unknown>, string][])[0] ?? [];
      expect(name).toBe("error");
      expect(payload?.["type"]).toBe("forbidden");
    });

    it("the minted API key is REFUSED by IMAP login", async () => {
      expect(apiKey, "depends on the first test minting a key").not.toBe("");
      const reply = await imapLogin(env.ca, `${mintedPart}@${DOMAIN}`, apiKey);
      expect(reply).toMatch(/^a1 (NO|BAD)/m);
    });

    it("the minted API key is REJECTED for SMTP AUTH on the submission port", async () => {
      expect(apiKey, "depends on the first test minting a key").not.toBe("");
      const transport = nodemailer.createTransport({
        host: SMTP_HOST,
        port: SMTP_SUBMISSION_PORT,
        secure: false,
        requireTLS: true,
        auth: { user: `${mintedPart}@${DOMAIN}`, pass: apiKey },
        tls: { ca: env.ca },
        connectionTimeout: 10_000,
      });
      await expect(
        transport.sendMail({
          from: `${mintedPart}@${DOMAIN}`,
          to: "bob@beta.test",
          subject: "p105 smtp must fail",
          text: "x",
        }),
      ).rejects.toMatchObject({ code: "EAUTH" });
    });
  },
);
