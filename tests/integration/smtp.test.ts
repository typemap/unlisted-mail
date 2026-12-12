// Real SMTP lifecycle tests against the local Stalwart + Mailpit stack. No mocks.
// Skipped (with the reason printed) when the stack is not running or not bootstrapped.
import nodemailer from "nodemailer";
import { describe, expect, it } from "vitest";
import {
  ALICE,
  BOB,
  SMTP_HOST,
  SMTP_INBOUND_PORT,
  SMTP_SUBMISSION_PORT,
  checkAvailability,
  findEmailsBySubject,
  poll,
  queuedMessageCount,
  sinkSearch,
  uniqueToken,
  type StalwartEnv,
} from "./helpers/stalwart.js";

const availability = await checkAvailability();
if (!availability.available) {
  console.warn(`[smtp.test] SKIPPED: ${availability.reason}`);
}
const env = availability.env as StalwartEnv;

function submissionTransport(user: string) {
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_SUBMISSION_PORT,
    secure: false,
    requireTLS: true, // STARTTLS is mandatory: Stalwart offers AUTH only after TLS
    auth: { user, pass: env.mailboxPassword },
    tls: { ca: env.ca }, // pinned dev certificate, full verification (SAN has 127.0.0.1)
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
  });
}

function inboundTransport() {
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_INBOUND_PORT,
    secure: false,
    opportunisticTLS: true,
    tls: { ca: env.ca },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
  });
}

describe.skipIf(!availability.available)("local SMTP lifecycle (Stalwart + Mailpit)", () => {
  it("(a) authenticated submission on 2587: alice@alpha.test -> bob@beta.test arrives (read over JMAP)", async () => {
    const token = uniqueToken("submit");
    const info = await submissionTransport(ALICE).sendMail({
      from: ALICE,
      to: BOB,
      subject: `smtp-test ${token}`,
      text: `hello from alice ${token}`,
    });
    expect(info.accepted).toEqual([BOB]);

    const found = await poll(async () => {
      const mails = await findEmailsBySubject(env, BOB, token);
      return mails.length > 0 ? mails : undefined;
    });
    expect(found, "message did not reach bob's mailbox").toBeDefined();
    expect(found).toHaveLength(1);
    expect(found?.[0]?.from).toEqual([ALICE]);
    expect(found?.[0]?.to).toEqual([BOB]);
    expect(found?.[0]?.preview).toContain(token);
    // Sender must not get a copy of an external-bound or unrelated message.
    expect(await findEmailsBySubject(env, ALICE, token)).toHaveLength(0);
  });

  it("(b) inbound injection on 2525 as an external sender is delivered", async () => {
    const token = uniqueToken("inbound");
    const info = await inboundTransport().sendMail({
      envelope: { from: "someone@external.test", to: [ALICE] },
      from: "Someone <someone@external.test>",
      to: ALICE,
      subject: `smtp-test ${token}`,
      text: `inbound message ${token}`,
    });
    expect(info.accepted).toEqual([ALICE]);

    const found = await poll(async () => {
      const mails = await findEmailsBySubject(env, ALICE, token);
      return mails.length > 0 ? mails : undefined;
    });
    expect(found, "inbound message was not delivered").toBeDefined();
    expect(found).toHaveLength(1);
    expect(found?.[0]?.from).toEqual(["someone@external.test"]);
    // Nothing leaked to the other mailbox or to the sink.
    expect(await findEmailsBySubject(env, BOB, token)).toHaveLength(0);
    expect(await sinkSearch(token)).toHaveLength(0);
  });

  it("(c) a message to an external address lands only in Mailpit (no real egress, nothing delivered locally)", async () => {
    const token = uniqueToken("external");
    const external = "someone@example.com";
    const info = await submissionTransport(ALICE).sendMail({
      from: ALICE,
      to: external,
      subject: `smtp-test ${token}`,
      text: `to the outside world ${token}`,
    });
    expect(info.accepted).toEqual([external]);

    const sunk = await poll(async () => {
      const msgs = await sinkSearch(token);
      return msgs.length > 0 ? msgs : undefined;
    }, { timeoutMs: 30_000 });
    expect(sunk, "message did not arrive in Mailpit").toBeDefined();
    expect(sunk).toHaveLength(1);
    expect(sunk?.[0]?.To.map((t) => t.Address)).toEqual([external]);
    expect(sunk?.[0]?.From.Address).toBe(ALICE);

    // Not delivered to any local mailbox (neither recipient nor the other test mailbox)...
    expect(await findEmailsBySubject(env, BOB, token)).toHaveLength(0);
    // ...and nothing is stuck in the Stalwart outbound queue (the relay hand-off completed).
    const drained = await poll(async () => (await queuedMessageCount(env)) === 0, { timeoutMs: 15_000 });
    expect(drained, "Stalwart outbound queue is not empty").toBe(true);
  });

  it("(d) relaying to an external domain without authentication is rejected (587 and 25)", async () => {
    const token = uniqueToken("relay");
    for (const port of [SMTP_SUBMISSION_PORT, SMTP_INBOUND_PORT]) {
      const transport = nodemailer.createTransport({
        host: SMTP_HOST,
        port,
        secure: false,
        opportunisticTLS: true,
        tls: { ca: env.ca },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
      });
      await expect(
        transport.sendMail({
          envelope: { from: "attacker@external.test", to: ["victim@example.com"] },
          from: "attacker@external.test",
          to: "victim@example.com",
          subject: `smtp-test ${token}`,
          text: "open relay probe",
        }),
        `port ${port} must reject unauthenticated relay`,
      ).rejects.toMatchObject({ responseCode: expect.any(Number) });
    }
    // Wrong password on submission is rejected too.
    const badAuth = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_SUBMISSION_PORT,
      secure: false,
      requireTLS: true,
      auth: { user: ALICE, pass: "definitely-not-the-password" },
      tls: { ca: env.ca },
    });
    await expect(
      badAuth.sendMail({ from: ALICE, to: "victim@example.com", subject: `smtp-test ${token}`, text: "x" }),
    ).rejects.toMatchObject({ code: "EAUTH" });

    // Give a mis-routed message time to show up, then assert nothing reached the sink.
    await new Promise((r) => setTimeout(r, 1500));
    expect(await sinkSearch(token)).toHaveLength(0);
  });
});
