import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, like, sql } from "drizzle-orm";
import { createDb, pingDb, schema } from "./index.js";

const url = process.env["DATABASE_URL"];
if (!url) {
  console.warn("[database integration] SKIPPED: DATABASE_URL is not set (put it in root .dev.vars)");
}

const RUN = `t${randomBytes(4).toString("hex")}`;
const TABLES = [
  "users", "domains", "domain_verifications", "mailboxes", "aliases", "sessions", "devices",
  "credentials", "recovery_codes", "public_keys", "encrypted_key_bundles", "preferences",
  "encrypted_contacts", "security_events", "rate_limits",
];

/** Postgres error code, unwrapping the driver/drizzle error chain. Never exposes the message. */
function pgCode(e: unknown): string | undefined {
  for (let cur: unknown = e, i = 0; cur && i < 5; i++, cur = (cur as { cause?: unknown }).cause) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}
async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return pgCode(e) ?? "unknown";
  }
  return undefined;
}

describe.skipIf(!url)("database (Neon dev)", () => {
  const db = createDb(url ?? "postgresql://unused");
  const { users, domains, mailboxes, aliases, sessions, publicKeys, credentials } = schema;
  let n = 0;
  const uniq = (label: string) => `${RUN}-${label}-${n++}`;

  const mkUser = async () =>
    (await db.insert(users).values({ login: `${uniq("u")}@test.invalid` }).returning())[0]!;
  const mkDomain = async (extra: Partial<typeof domains.$inferInsert> = {}) =>
    (
      await db
        .insert(domains)
        .values({ name: `${uniq("d")}.test`, idempotencyKey: uniq("idem"), ...extra })
        .returning()
    )[0]!;
  const hash = () => new Uint8Array(randomBytes(32));

  beforeAll(async () => {
    await pingDb(db);
  });

  afterAll(async () => {
    // Only rows created by this run. Deleting users cascades mailboxes etc.; domains are RESTRICTed after.
    await db.delete(users).where(like(users.login, `${RUN}-%`));
    await db.delete(domains).where(like(domains.name, `${RUN}-%`));
  });

  it("answers select 1", async () => {
    await expect(pingDb(db)).resolves.toBeUndefined();
  });

  it("has all tables from the migration", async () => {
    const res = await db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public'`,
    );
    const names = res.rows.map((r) => (r as { table_name: string }).table_name);
    for (const t of TABLES) expect(names, `missing table ${t}`).toContain(t);
  });

  it("enforces unique domain names", async () => {
    const d = await mkDomain();
    const code = await codeOf(db.insert(domains).values({ name: d.name, idempotencyKey: uniq("idem") }));
    expect(code).toBe("23505");
  });

  it("enforces unique session token_hash and stores no raw token", async () => {
    const u = await mkUser();
    const tokenHash = hash();
    const now = new Date();
    const later = new Date(now.getTime() + 3600_000);
    const row = { userId: u.id, tokenHash, idleExpiresAt: later, absoluteExpiresAt: later };
    await db.insert(sessions).values(row);
    expect(await codeOf(db.insert(sessions).values(row))).toBe("23505");
    const [back] = await db.select().from(sessions).where(eq(sessions.userId, u.id));
    expect(Array.from(back!.tokenHash)).toEqual(Array.from(tokenHash));
    expect(Object.keys(back!)).not.toContain("token");
    // wrong-length hashes are rejected
    expect(
      await codeOf(db.insert(sessions).values({ ...row, tokenHash: new Uint8Array(5) })),
    ).toBe("23514");
  });

  it("defaults catch_all_enabled and receive_enabled to false", async () => {
    const u = await mkUser();
    const d = await mkDomain();
    expect(d.catchAllEnabled).toBe(false);
    expect(d.verificationMode).toBe("local");
    expect(d.provisionStatus).toBe("pending");
    const [m] = await db
      .insert(mailboxes)
      .values({ ownerUserId: u.id, domainId: d.id, localPart: "alice", idempotencyKey: uniq("idem") })
      .returning();
    expect(m!.receiveEnabled).toBe(false);
    expect(m!.disabled).toBe(false);
    expect(m!.provisionStatus).toBe("pending");
    // duplicate local_part + domain
    expect(
      await codeOf(
        db
          .insert(mailboxes)
          .values({ ownerUserId: u.id, domainId: d.id, localPart: "alice", idempotencyKey: uniq("idem") }),
      ),
    ).toBe("23505");
  });

  it("cascades from users, restricts domain deletion, keeps audit events", async () => {
    const u = await mkUser();
    const d = await mkDomain();
    const [m] = await db
      .insert(mailboxes)
      .values({ ownerUserId: u.id, domainId: d.id, localPart: "bob", idempotencyKey: uniq("idem") })
      .returning();
    await db.insert(aliases).values({
      domainId: d.id,
      address: `${uniq("a")}@${d.name}`,
      targetMailboxId: m!.id,
      idempotencyKey: uniq("idem"),
    });
    await db.insert(publicKeys).values({
      mailboxId: m!.id,
      fingerprint: randomBytes(20).toString("hex"),
      armored: "-----BEGIN PGP PUBLIC KEY BLOCK-----",
    });
    await db.insert(credentials).values({
      userId: u.id,
      type: "password",
      secretHash: "$argon2id$test",
    });
    const later = new Date(Date.now() + 3600_000);
    await db
      .insert(sessions)
      .values({ userId: u.id, tokenHash: hash(), idleExpiresAt: later, absoluteExpiresAt: later });
    const [ev] = await db
      .insert(schema.securityEvents)
      .values({ type: "test.event", userId: u.id, details: { run: RUN } })
      .returning();

    // domain with mailboxes cannot be deleted
    expect(await codeOf(db.delete(domains).where(eq(domains.id, d.id)))).toBe("23001");

    await db.delete(users).where(eq(users.id, u.id));
    const count = async (t: string) =>
      Number(
        (await db.execute(sql.raw(`select count(*)::int as c from ${t} where ${t === "aliases" ? "target_mailbox_id" : t === "public_keys" ? "mailbox_id" : t === "mailboxes" ? "owner_user_id" : "user_id"} in ('${m!.id}', '${u.id}')`))).rows[0]!["c"],
      );
    for (const t of ["mailboxes", "aliases", "public_keys", "credentials", "sessions"]) {
      expect(await count(t), t).toBe(0);
    }
    const [kept] = await db.select().from(schema.securityEvents).where(eq(schema.securityEvents.id, ev!.id));
    expect(kept!.userId).toBeNull();
    await db.delete(schema.securityEvents).where(eq(schema.securityEvents.id, ev!.id));
  });

  it("enforces credential shapes and bundle rules", async () => {
    const u = await mkUser();
    // password without hash
    expect(await codeOf(db.insert(credentials).values({ userId: u.id, type: "password" }))).toBe("23514");
    // totp ciphertext requires nonce + key_id (F-08)
    expect(
      await codeOf(
        db.insert(credentials).values({ userId: u.id, type: "totp", ciphertext: new Uint8Array([1]) }),
      ),
    ).toBe("23514");
    await db.insert(credentials).values({
      userId: u.id,
      type: "totp",
      ciphertext: new Uint8Array([1, 2]),
      nonce: new Uint8Array(12),
      keyId: "k1",
    });
    // vault bundle versions cannot repeat
    const bundle = {
      userId: u.id,
      kind: "vault_passphrase_wrap" as const,
      ciphertext: new Uint8Array([1]),
      kdfParams: { s2k: "argon2" },
      version: 1,
    };
    await db.insert(schema.encryptedKeyBundles).values(bundle);
    expect(await codeOf(db.insert(schema.encryptedKeyBundles).values(bundle))).toBe("23505");
    await db.insert(schema.encryptedKeyBundles).values({ ...bundle, version: 2 });
    // mailbox_private_key needs a mailbox
    expect(
      await codeOf(
        db.insert(schema.encryptedKeyBundles).values({ ...bundle, kind: "mailbox_private_key" }),
      ),
    ).toBe("23514");
  });

  it("rejects a second catch-all per domain", async () => {
    const u = await mkUser();
    const d = await mkDomain();
    const [m] = await db
      .insert(mailboxes)
      .values({ ownerUserId: u.id, domainId: d.id, localPart: "c", idempotencyKey: uniq("idem") })
      .returning();
    const base = { domainId: d.id, targetMailboxId: m!.id, isCatchAll: true };
    await db.insert(aliases).values({ ...base, address: `*@${d.name}`, idempotencyKey: uniq("idem") });
    expect(
      await codeOf(
        db.insert(aliases).values({ ...base, address: `*@${d.name}`, idempotencyKey: uniq("idem") }),
      ),
    ).toBe("23505");
  });
});
