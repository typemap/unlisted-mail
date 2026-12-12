import { FakeJmapServer } from "./fakeJmap";
import type { FakeAccount, FakeAddress } from "./fakeJmap";

/** Deterministic, realistic mailbox content for tests and screenshots. Never imported by the app. */

const PEOPLE: FakeAddress[] = [
  { name: "Marta Kowalski", email: "marta@northwind.example" },
  { name: "Ioan Petrescu", email: "ioan@fieldnotes.example" },
  { name: "Priya Raman", email: "priya.raman@ledgerly.example" },
  { name: "Tomas Berg", email: "tomas@bergstudio.example" },
  { name: "Aiko Tanaka", email: "aiko@tanaka-lab.example" },
  { name: "Support, Hostly", email: "support@hostly.example" },
  { name: "Daniel Osei", email: "d.osei@pilot.example" },
  { name: "Lena Vogt", email: "lena@vogt.example" },
];

const SUBJECTS = [
  "Q3 roadmap review: notes and open questions",
  "Re: invoice 2291 / payment terms",
  "Lunch on Thursday?",
  "Your domain renewal is due in 14 days",
  "Draft of the privacy section, comments welcome",
  "Re: Re: venue for the offsite",
  "Build #4812 failed on main",
  "Photos from the weekend",
  "Fwd: contract amendment (v3)",
  "Quick question about the API quota",
  "Meeting notes 2026-12-03",
  "Receipt for your order",
  "Can you review the migration plan?",
  "Agenda for Monday",
  "Thanks, that worked",
];

const BODIES = [
  "Hi,\n\nI went through the latest version and wrote down a few open questions. The main one is whether we keep the two-step rollout or collapse it into one. I lean towards two steps, since it lets us verify the quota behaviour before it affects everyone.\n\nLet me know what you think and we can settle it on Monday.\n\nMarta",
  "Hello,\n\nPlease find the revised terms below. Net 30 stays, but the late fee is now capped at 1.5%. If this works for you I will send the signed copy today.\n\nBest,\nIoan",
  "Are you free Thursday around 12:30? There is a new place near the station that does a proper lunch menu. Happy to book if you say yes.\n\nPriya",
  "Short one: the quota on the free tier looks like it resets at midnight UTC, not on a rolling window. Is that intended? I could not find it in the docs.\n\nThanks,\nTomas",
  "Notes from today:\n\n- Ship the importer behind a flag\n- Aiko owns the docs pass\n- Revisit pricing after the January numbers\n\nNext sync in two weeks.",
];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

export const NEWSLETTER_HTML = `<!doctype html><html><head><title>x</title><style>
  body { background:#f4f1ea; font-family: Georgia, serif; }
  .card { background:#fff; max-width:560px; margin:0 auto; padding:24px; }
  h1 { font-size:22px; margin:0 0 8px; }
  .cta { display:inline-block; background:#1d4f9f; color:#fff; padding:8px 14px; text-decoration:none; }
  .hero { background-image:url(https://tracker.example/hero.png); height:8px; }
  @import url(https://tracker.example/fonts.css);
</style></head><body>
<div class="card">
  <div class="hero"></div>
  <h1>The December issue</h1>
  <p>Six essays on small software, plus the reading list we keep returning to. <a href="https://fieldnotes.example/issues/december">Read it online</a>.</p>
  <p><a class="cta" href="https://fieldnotes.example/subscribe?ref=mail">Manage your subscription</a></p>
  <p style="color:#555;font-size:12px">You are receiving this because you subscribed. <a href="https://evil.example/login">https://fieldnotes.example/unsubscribe</a></p>
  <img src="https://tracker.example/open.gif?u=abc123" width="1" height="1" alt="">
  <img src="https://cdn.fieldnotes.example/banner.png" width="520" height="120" alt="December banner">
  <script>document.title = 'owned'</script>
</div></body></html>`;

export const PGP_ARMOR = `-----BEGIN PGP MESSAGE-----

hQEMA3o3Xk5nQ1m1AQf/aYx0m3nqk0m8cE3m0hZ9p4mR1o2h6qQk0v5m3w3m7oZs
bW9ja2VkLWNpcGhlcnRleHQtZm9yLXRlc3RzLW9ubHktbm90LXJlYWwta2V5LWRh
dGE=
=AbCd
-----END PGP MESSAGE-----`;

export interface Seeded {
  server: FakeJmapServer;
  a: FakeAccount;
  b: FakeAccount;
}

/** Two mailboxes. `inboxCount` messages in the first mailbox's inbox so pagination can be exercised. */
export function seedFake(opts: { inboxCount?: number; now?: number } = {}): Seeded {
  const server = new FakeJmapServer();
  const a = server.addAccount("alex@alpha.test", "Alex Morgan");
  const b = server.addAccount("alex@beta.test", "Alex Morgan");
  const now = opts.now ?? Date.now();
  const rand = rng(7);
  const n = opts.inboxCount ?? 40;
  const archive = (acc: FakeAccount) => server.folder(acc, "archive").id;
  void archive;

  for (let i = 0; i < n; i++) {
    const from = PEOPLE[Math.floor(rand() * PEOPLE.length)] as FakeAddress;
    const subject = SUBJECTS[i % SUBJECTS.length] as string;
    const e = server.deliver(a, {
      from,
      subject,
      text: BODIES[i % BODIES.length] as string,
      receivedAt: new Date(now - (i * 47 + 3) * 60_000 - Math.floor(rand() * 30_000)).toISOString(),
    });
    if (i % 3 !== 0) e.keywords["$seen"] = true;
    if (i % 11 === 4) e.keywords["$flagged"] = true;
    if (i % 7 === 2) {
      server.blobs.set(`blob-seed-${i}`, { type: "application/pdf", bytes: new Uint8Array(48_210) });
      e.attachments.push({ blobId: `blob-seed-${i}`, name: "agenda.pdf", type: "application/pdf", size: 48_210 });
    }
  }

  // Second mailbox
  for (let i = 0; i < 12; i++) {
    const from = PEOPLE[(i + 3) % PEOPLE.length] as FakeAddress;
    const e = server.deliver(b, {
      from,
      subject: SUBJECTS[(i + 5) % SUBJECTS.length] as string,
      text: BODIES[(i + 2) % BODIES.length] as string,
      receivedAt: new Date(now - (i * 95 + 20) * 60_000).toISOString(),
    });
    if (i % 2) e.keywords["$seen"] = true;
  }

  // Interesting messages, newest of the first mailbox
  const fresh = (mins: number) => new Date(now - mins * 60_000).toISOString();
  server.deliver(a, {
    from: { name: "Field Notes", email: "news@fieldnotes.example" },
    subject: "The December issue: small software, long reading list",
    text: "Six essays on small software. Read it online: https://fieldnotes.example/issues/december",
    html: NEWSLETTER_HTML,
    receivedAt: fresh(1),
  });
  server.deliver(a, {
    from: { name: "Priya Raman", email: "priya.raman@ledgerly.example" },
    subject: "Encrypted: keys for the shared vault",
    text: PGP_ARMOR,
    receivedAt: fresh(2),
    headers: { contentType: 'multipart/encrypted; protocol="application/pgp-encrypted"; boundary=x', authResults: ["mx.fake.test; spf=pass; dkim=pass; dmarc=pass"] },
  });
  server.deliver(a, {
    from: { name: "billing@paypal.com", email: "notice@secure-pay-verify.example" },
    subject: "Action required: confirm your account",
    text: "Your account will be closed. Visit https://secure-pay-verify.example/confirm to keep it.",
    replyTo: [{ name: null, email: "help@collector.example" }],
    receivedAt: fresh(4),
    headers: { authResults: ["mx.fake.test; spf=fail smtp.mailfrom=secure-pay-verify.example; dkim=none; dmarc=fail"], received: ["from relay.example by mx.fake.test with ESMTP id z"] },
  });
  server.blobs.set("blob-contract", { type: "application/pdf", bytes: new Uint8Array(182_400) });
  server.blobs.set("blob-diagram", { type: "image/svg+xml", bytes: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>") });
  server.deliver(a, {
    from: { name: "Marta Kowalski", email: "marta@northwind.example" },
    subject: "Contract amendment v3 and the architecture diagram",
    text: "Hi Alex,\n\nAttached are the amendment (PDF) and the diagram (SVG) we discussed. Please look at section 4.2 before we sign.\n\nMarta",
    attachments: [
      { blobId: "blob-contract", name: "amendment-v3.pdf", type: "application/pdf", size: 182_400 },
      { blobId: "blob-diagram", name: "architecture.svg", type: "image/svg+xml", size: 91 },
    ],
    receivedAt: fresh(6),
  });
  const t = server.deliver(a, {
    from: { name: "Tomas Berg", email: "tomas@bergstudio.example" },
    subject: "Re: venue for the offsite",
    text: "I called them: the lakeside room is free on the 14th and 15th. Deposit is 20%.\n\nTomas",
    receivedAt: fresh(30),
  });
  server.deliver(a, {
    from: { name: "Lena Vogt", email: "lena@vogt.example" },
    subject: "Re: venue for the offsite",
    text: "Lakeside works for me. Can someone confirm the headcount?\n\nLena",
    threadId: t.threadId,
    inReplyTo: t.messageId,
    receivedAt: fresh(18),
  });

  // Sent and drafts, so those folders are not empty
  server.deliver(
    a,
    { from: { name: "Alex Morgan", email: a.address }, to: [{ name: "Marta Kowalski", email: "marta@northwind.example" }], subject: "Re: Q3 roadmap review", text: "Thanks Marta. Two steps it is.\n\nAlex", keywords: { $seen: true }, receivedAt: fresh(300) },
    "sent",
  );
  server.deliver(
    a,
    { from: { name: "Alex Morgan", email: a.address }, to: [{ name: null, email: "ioan@fieldnotes.example" }], subject: "Draft: reply on payment terms", text: "Ioan, quick note on the late fee", keywords: { $seen: true, $draft: true }, receivedAt: fresh(500) },
    "drafts",
  );
  server.deliver(
    a,
    { from: PEOPLE[5] as FakeAddress, subject: "You won a prize", text: "Click here.", receivedAt: fresh(900) },
    "junk",
  );
  return { server, a, b };
}
