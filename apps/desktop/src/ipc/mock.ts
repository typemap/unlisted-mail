import { SEED_ACCOUNTS, SEED_MESSAGES } from "./mockdata";
import type { HtmlKind, SeedMessage } from "./mockdata";
import type {
  Account,
  AccountId,
  AppError,
  AppEvent,
  Attachment,
  Backend,
  DiscoveredConfig,
  Draft,
  Folder,
  FolderRole,
  MailboxRef,
  MessageDetail,
  MessageSummary,
  OAuthProvider,
  Page,
  Provider,
  ServerConfig,
} from "./types";

export interface MockOptions {
  /** Fixed latency in ms. Default: jitter 50-240ms. Tests pass 0. */
  latency?: number;
  /** Periodic fake sync blips and incoming mail. Default true; tests pass false. */
  ambient?: boolean;
  now?: () => number;
  /** Start with no accounts (onboarding). */
  empty?: boolean;
  /** Simulated browser round trip for OAuth sign-in, in ms. Default 2000 (30 when `latency` is 0). */
  oauthDelay?: number;
  /** Simulates a build without OAuth client ids: `add_oauth_account` / `reauth_oauth` reject with `oauth_unavailable`. */
  oauthUnavailable?: boolean;
}

interface MockMessage {
  detail: MessageDetail;
  html: HtmlKind | null;
  body: string;
  imageCount: number;
}

const ROLES: { role: FolderRole; name: string; path: string }[] = [
  { role: "inbox", name: "Inbox", path: "INBOX" },
  { role: "sent", name: "Sent", path: "Sent" },
  { role: "drafts", name: "Drafts", path: "Drafts" },
  { role: "archive", name: "Archive", path: "Archive" },
  { role: "junk", name: "Spam", path: "Junk" },
  { role: "trash", name: "Trash", path: "Trash" },
];

const PALETTE = ["hsl(200 85% 72%)", "hsl(340 80% 76%)", "hsl(20 90% 72%)", "hsl(120 45% 70%)"];

function err(code: AppError["code"], message: string): AppError {
  return { code, message };
}

function svg(w: number, h: number, a: string, b: string, label: string): string {
  const s =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>` +
    `<rect width="100%" height="100%" fill="url(#g)"/>` +
    `<text x="50%" y="50%" fill="#fff" font-family="sans-serif" font-size="14" text-anchor="middle" dominant-baseline="middle">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(s)}`;
}

/** What Rust would produce: remote images swapped for a placeholder until allowed (here the "remote" image is a local stand-in). */
function img(allowed: boolean, w: number, h: number, a: string, b: string, alt: string): string {
  const src = allowed ? svg(w, h, a, b, alt) : svg(w, h, "#eceef2", "#dfe3ea", "");
  const blocked = allowed ? "" : " data-blocked=\"true\"";
  return `<img src="${src}" width="${w}" height="${h}" alt="${alt}"${blocked} style="display:block;max-width:100%;height:auto;border-radius:8px">`;
}

function htmlBody(kind: HtmlKind, from: string, text: string, allowed: boolean): string {
  const wrap = (inner: string) =>
    `<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;color:#1a1d24">${inner}</div>`;
  switch (kind) {
    case "newsletter":
      return wrap(
        img(allowed, 560, 220, "#4a7bd0", "#7ad7b0", "Hero illustration") +
          `<h1 style="font-size:26px;line-height:1.2;margin:22px 0 8px">${esc(text.split(".")[0] ?? "")}.</h1>` +
          `<p style="font-size:16px;line-height:1.6;color:#454b57">This month: a long look at why the smallest tools tend to last the longest, an interview with a map maker, and the notes from our reader survey.</p>` +
          img(allowed, 560, 140, "#d9a24a", "#e86f6f", "Section illustration") +
          `<p style="font-size:16px;line-height:1.6;color:#454b57">Read the full issue in your browser, or reply to this email and tell us what you are building.</p>` +
          `<p style="margin:24px 0"><a href="https://example.com/issue" style="background:#1a1d24;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-family:sans-serif;font-size:14px">Read the issue</a></p>` +
          `<p style="font-size:12px;color:#8a909c;font-family:sans-serif">You receive this because you subscribed. ${img(allowed, 1, 1, "#fff", "#fff", "")}</p>`,
      );
    case "receipt":
      return wrap(
        `<p style="font-family:sans-serif;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280">${esc(from)}</p>` +
          img(allowed, 120, 32, "#2b3a55", "#3d5a8a", "Logo") +
          `<h2 style="font-size:22px;margin:18px 0 6px">Thank you for your payment</h2>` +
          `<p style="font-family:sans-serif;font-size:14px;color:#454b57">${esc(text)}</p>` +
          `<table style="width:100%;border-collapse:collapse;font-family:sans-serif;font-size:14px;margin-top:16px"><tr><td style="padding:8px 0;border-bottom:1px solid #e5e7eb">Item</td><td style="text-align:right;border-bottom:1px solid #e5e7eb">Amount</td></tr><tr><td style="padding:8px 0">Order total</td><td style="text-align:right"><strong>see above</strong></td></tr></table>` +
          img(allowed, 1, 1, "#fff", "#fff", ""),
      );
    case "digest":
      return wrap(
        img(allowed, 560, 90, "#243b6b", "#6b4aa0", "Digest header") +
          `<h2 style="font-family:sans-serif;font-size:20px;margin:18px 0 10px">${esc(text.split(".")[0] ?? "")}</h2>` +
          `<ul style="font-family:sans-serif;font-size:14px;line-height:1.8;color:#454b57;padding-left:18px"><li>Move onboarding copy to Done</li><li>Fix focus ring on dark surfaces</li><li>Draft the desktop release notes</li></ul>` +
          `<p style="font-family:sans-serif;font-size:12px;color:#8a909c">Manage notification settings in your profile.</p>`,
      );
    case "invite":
      return wrap(
        `<div style="border:1px solid #d9dde5;border-radius:12px;padding:18px;font-family:sans-serif">` +
          `<p style="margin:0 0 4px;font-size:12px;color:#6b7280">INVITATION</p><h2 style="margin:0 0 8px;font-size:20px">${esc(text.split(".")[0] ?? "")}</h2>` +
          `<p style="margin:0;font-size:14px;color:#454b57">Meeting room 2, or join from the video link.</p></div>` +
          img(allowed, 1, 1, "#fff", "#fff", ""),
      );
  }
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function snippetOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 140);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function hostFromEmail(email: string): string {
  return email.split("@")[1]?.toLowerCase() ?? "";
}

const PRESETS: Record<string, { provider: Provider; imap: string; smtp: string; note?: string; oauth?: OAuthProvider }> = {
  "gmail.com": { provider: "gmail", imap: "imap.gmail.com", smtp: "smtp.gmail.com", oauth: "google", note: "Gmail needs an app password. Turn on 2-Step Verification, then create one in your Google Account." },
  "googlemail.com": { provider: "gmail", imap: "imap.gmail.com", smtp: "smtp.gmail.com", oauth: "google", note: "Gmail needs an app password. Turn on 2-Step Verification, then create one in your Google Account." },
  "outlook.com": { provider: "outlook", imap: "outlook.office365.com", smtp: "smtp-mail.outlook.com", oauth: "microsoft", note: "Outlook.com and Hotmail need an app password when two-step verification is on." },
  "hotmail.com": { provider: "outlook", imap: "outlook.office365.com", smtp: "smtp-mail.outlook.com", oauth: "microsoft", note: "Outlook.com and Hotmail need an app password when two-step verification is on." },
  "live.com": { provider: "outlook", imap: "outlook.office365.com", smtp: "smtp-mail.outlook.com", oauth: "microsoft", note: "Outlook.com and Hotmail need an app password when two-step verification is on." },
  "yahoo.com": { provider: "yahoo", imap: "imap.mail.yahoo.com", smtp: "smtp.mail.yahoo.com", note: "Yahoo needs an app password for third-party mail apps." },
  "icloud.com": { provider: "icloud", imap: "imap.mail.me.com", smtp: "smtp.mail.me.com", note: "iCloud Mail needs an app-specific password from your Apple ID settings." },
  "fastmail.com": { provider: "fastmail", imap: "imap.fastmail.com", smtp: "smtp.fastmail.com", note: "Fastmail needs an app password with IMAP and SMTP access." },
};

/** Every unlisted domain (mirrors DOMAINS in src-tauri/src/unlisted/mod.rs). */
for (const d of ["unlistd.xyz", "bloodwall.fun", "crimeteam.co", "cuturself.lol", "doxer.vip", "e-girl.wtf", "feds.ceo", "larper.vip", "popstar.bio"])
  PRESETS[d] = { provider: "unlisted", imap: "", smtp: "", note: "Sign in with your unlisted password" };

/** Mock credentials for unlisted sign-in. Not secrets: demo data only. */
const UNLISTED_PASSWORD = "correct horse battery staple";
const UNLISTED_TOTP = "123456";
const RATE_LIMIT_SECONDS = 3700;

export interface MockBackend extends Backend {
  /** Test/dev hook: push an event as if Rust had sent it. */
  emit(e: AppEvent): void;
  /** Test/dev hook: add an incoming message to an account's inbox and emit events. */
  deliver(accountId: AccountId, from: [string, string], subject: string, body: string): MessageSummary;
  dispose(): void;
}

export function createMockBackend(opts: MockOptions = {}): MockBackend {
  const now = opts.now ?? Date.now;
  const lat = async (min = 50, max = 240) => {
    if (opts.latency !== undefined) {
      if (opts.latency > 0) await sleep(opts.latency);
      return;
    }
    await sleep(min + Math.random() * (max - min));
  };

  const accounts: Account[] = [];
  const folders: Folder[] = [];
  const messages = new Map<string, MockMessage>();
  const allowedRemote = new Set<string>();
  const handlers = new Set<(e: AppEvent) => void>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  let seq = 0;
  const nid = (p: string) => `${p}-${++seq}`;

  const emit = (e: AppEvent) => handlers.forEach((h) => h(e));

  function makeFolders(accountId: AccountId, withProjects = false): void {
    for (const r of ROLES)
      folders.push({ id: `${accountId}:${r.path}`, accountId, name: r.name, path: r.path, role: r.role, unread: 0, total: 0 });
    if (withProjects) folders.push({ id: `${accountId}:Projects`, accountId, name: "Projects", path: "Projects", role: null, unread: 0, total: 0 });
  }
  const folderFor = (accountId: AccountId, role: string): Folder | undefined =>
    folders.find((f) => f.accountId === accountId && (f.role === role || (role === "projects" && f.path === "Projects")));

  function insert(accountId: AccountId, s: SeedMessage, at = now() - s.ago * 60_000): MockMessage {
    const folder = folderFor(accountId, s.role);
    if (!folder) throw err("internal", `seed folder ${s.role}`);
    const acct = accounts.find((a) => a.id === accountId);
    const to = s.to ?? [acct?.displayName ?? null, acct?.email ?? ""];
    const id = nid("m");
    const hasHtml = s.html !== undefined;
    const imageCount = s.html === "newsletter" ? 3 : s.html === "receipt" ? 2 : s.html === "digest" ? 1 : s.html === "invite" ? 1 : 0;
    const attachments: Attachment[] = (s.files ?? []).map(([filename, mimeType, size], i) => ({ id: `${id}-a${i}`, filename, mimeType, size, inline: false }));
    const detail: MessageDetail = {
      id,
      accountId,
      folderId: folder.id,
      threadId: s.thread ? `${accountId}:${s.thread}` : id,
      from: [{ name: s.from[0], email: s.from[1] }],
      to: [{ name: to[0], email: to[1] }],
      cc: [],
      bcc: [],
      replyTo: [],
      subject: s.subject,
      snippet: snippetOf(s.body),
      date: new Date(at).toISOString(),
      unread: !!s.unread,
      starred: !!s.starred,
      hasAttachments: attachments.length > 0,
      messageIdHeader: `<${id}@mock.local>`,
      html: null,
      text: s.body,
      remoteContentBlocked: 0,
      remoteContentAllowed: false,
      attachments,
    };
    const m: MockMessage = { detail, html: hasHtml ? (s.html ?? null) : null, body: s.body, imageCount };
    messages.set(id, m);
    return m;
  }

  function seedAccount(key: string): Account {
    const sa = SEED_ACCOUNTS.find((a) => a.key === key);
    if (!sa) throw err("internal", "seed account");
    const acct: Account = {
      id: `acc-${key}`,
      email: sa.email,
      displayName: sa.displayName,
      provider: sa.provider,
      color: sa.color,
      status: "ok",
      lastSyncAt: new Date(now() - 4 * 60_000).toISOString(),
      auth: sa.provider === "unlisted" ? "session" : "password",
    };
    accounts.push(acct);
    makeFolders(acct.id, key === "harbor");
    return acct;
  }

  if (!opts.empty) {
    for (const sa of SEED_ACCOUNTS) seedAccount(sa.key);
    for (const s of SEED_MESSAGES) insert(`acc-${s.acc}`, s);
    // Older filler so the list has a long tail (infinite scroll) without hand-writing every row.
    const filler: [string, string, string][] = [
      ["GitHub", "notifications@github.example", "[harbor/site] Run failed: lint (main)"],
      ["Linear", "notifications@linear.example", "Hana assigned you ATL-212"],
      ["Stripe", "receipts@stripe.example", "Payout of 3,420.00 EUR is on its way"],
      ["Calendar", "calendar@harborstudio.eu", "Reminder: Standup, tomorrow 09:30"],
      ["Figma", "no-reply@figma.example", "Weekly activity in Harbor / Brand"],
      ["Tomas Berg", "tomas@harborstudio.eu", "Lunch next week?"],
      ["Hana Okafor", "hana@harborstudio.eu", "Updated holiday calendar"],
      ["Elena Marchetti", "elena@harborstudio.eu", "Moodboard v1"],
    ];
    filler.forEach(([n, e, subject], i) =>
      insert("acc-harbor", { acc: "harbor", role: "inbox", ago: 14000 + i * 1300, from: [n, e], subject, body: `${subject}.\n\nThis is an automated or short message kept for the sake of a realistic mailbox.` }),
    );
    ["Weekly reading list", "Your photos from last year", "Security alert", "Order shipped", "Reminder: renew passport", "Concert tickets on sale", "Invoice available"].forEach((subject, i) =>
      insert("acc-gmail", { acc: "gmail", role: "inbox", ago: 15000 + i * 1700, from: ["Notifications", `info${i}@service.example`], subject, body: `${subject}. Details inside.` }),
    );
  }

  // ---- ambient liveliness ----
  if (opts.ambient !== false && !opts.empty) {
    timers.add(
      setInterval(() => {
        const a = accounts.find((x) => x.id === "acc-gmail");
        if (!a || a.status !== "ok") return;
        a.status = "syncing";
        emit({ type: "account_status", accountId: a.id, status: "syncing" });
        setTimeout(() => {
          a.status = "ok";
          a.lastSyncAt = new Date(now()).toISOString();
          emit({ type: "account_status", accountId: a.id, status: "ok" });
        }, 2200);
      }, 28_000),
    );
    timers.add(
      setInterval(() => {
        deliver("acc-unlisted", ["Lena Vogt", "lena@unlistd.xyz"], "Re: Venue for the offsite (one more thing)", "Also: can we have the room until 17:00? Lena");
      }, 75_000),
    );
  }

  function deliver(accountId: AccountId, from: [string, string], subject: string, body: string): MessageSummary {
    const m = insert(accountId, { acc: "unlisted", role: "inbox", ago: 0, from, subject, body, unread: true });
    emit({ type: "messages_changed", accountId, folderIds: [m.detail.folderId] });
    emit({ type: "new_mail", accountId, count: 1 });
    return summary(m.detail);
  }

  const summary = (d: MessageDetail): MessageSummary => ({
    id: d.id,
    accountId: d.accountId,
    folderId: d.folderId,
    threadId: d.threadId,
    from: d.from,
    to: d.to,
    subject: d.subject,
    snippet: d.snippet,
    date: d.date,
    unread: d.unread,
    starred: d.starred,
    hasAttachments: d.hasAttachments,
  });

  const roleOf = (folderId: string): FolderRole | null => folders.find((f) => f.id === folderId)?.role ?? null;

  function inMailbox(d: MessageDetail, box: MailboxRef): boolean {
    const role = roleOf(d.folderId);
    if (box.kind === "folder") return d.folderId === box.folderId;
    switch (box.role) {
      case "starred":
        return d.starred && role !== "trash" && role !== "junk";
      case "unread":
        return d.unread && role === "inbox";
      default:
        return role === box.role;
    }
  }

  function page(list: MessageDetail[], cursor: string | undefined, limit: number): Page<MessageSummary> {
    const sorted = [...list].sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    const start = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
    const items = sorted.slice(start, start + limit).map(summary);
    const next = start + limit < sorted.length ? String(start + limit) : null;
    return { items, nextCursor: next };
  }

  function recount(): void {
    for (const f of folders) {
      const mine = [...messages.values()].filter((m) => m.detail.folderId === f.id);
      f.total = mine.length;
      f.unread = f.role === "drafts" || f.role === "trash" || f.role === "junk" ? 0 : mine.filter((m) => m.detail.unread).length;
    }
  }

  function detailOf(id: string): MockMessage {
    const m = messages.get(id);
    if (!m) throw err("not_found", "That message is no longer available.");
    return m;
  }

  function render(m: MockMessage): MessageDetail {
    const allowed = allowedRemote.has(m.detail.id);
    const from = m.detail.from[0];
    return {
      ...m.detail,
      html: m.html ? htmlBody(m.html, from?.name ?? from?.email ?? "", m.body, allowed) : null,
      remoteContentBlocked: m.html && !allowed ? m.imageCount : 0,
      remoteContentAllowed: allowed,
    };
  }

  function touched(ms: MockMessage[]): void {
    recount();
    const by = new Map<string, Set<string>>();
    for (const m of ms) {
      const s = by.get(m.detail.accountId) ?? new Set<string>();
      s.add(m.detail.folderId);
      by.set(m.detail.accountId, s);
    }
    for (const [accountId, ids] of by) emit({ type: "messages_changed", accountId, folderIds: [...ids] });
  }

  function validEmail(e: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
  }

  const backend: MockBackend = {
    async discoverConfig({ email }) {
      await lat(250, 700);
      if (!validEmail(email)) throw err("invalid_input", "That does not look like an email address.");
      const domain = hostFromEmail(email);
      const preset = PRESETS[domain];
      const mk = (imap: string, smtp: string): ServerConfig => ({
        imapHost: imap,
        imapPort: 993,
        imapSecurity: "tls",
        smtpHost: smtp,
        smtpPort: 465,
        smtpSecurity: "tls",
        username: email,
      });
      if (preset?.provider === "unlisted")
        return { config: { ...mk("", ""), imapPort: 0, smtpPort: 0, username: "" }, source: "preset", note: preset.note ?? "", accountType: "unlisted", oauth: null };
      const out: DiscoveredConfig = preset
        ? { config: mk(preset.imap, preset.smtp), source: "preset", accountType: "imap", oauth: preset.oauth ?? null, ...(preset.note ? { note: preset.note } : {}) }
        : domain.endsWith(".example") || domain === "harborstudio.eu"
          ? { config: mk(`imap.${domain}`, `smtp.${domain}`), source: "autoconfig", accountType: "imap", oauth: null }
          : { config: mk(`mail.${domain}`, `mail.${domain}`), source: "guess", accountType: "imap", oauth: null, note: "We could not find published settings for this domain. These are a guess; check them under Advanced." };
      return out;
    },
    async testConnection({ email, password, config }) {
      await lat(500, 1100);
      if (!password) throw err("invalid_input", "Enter the password.");
      if (!config.imapHost || !config.smtpHost) throw err("invalid_input", "Server settings are incomplete.");
      if (password === "wrong") throw err("auth_failed", `${config.imapHost} rejected the sign-in for ${email}. Check the password (Gmail and Outlook need an app password).`);
      if (password === "offline") throw err("network", `Could not reach ${config.imapHost}:${config.imapPort}.`);
      if (password === "tls") throw err("tls", `The certificate presented by ${config.imapHost} is not trusted.`);
    },
    async addAccount({ email, displayName }) {
      await lat(300, 600);
      return createAccount(email, displayName);
    },
    async addUnlistedAccount({ email, password, totpCode, displayName }) {
      await lat(400, 800);
      unlistedAuth(email, password, totpCode);
      return createAccount(email, displayName ?? "");
    },
    async addOauthAccount({ provider, loginHint, displayName }) {
      oauthGuard();
      await browserRoundTrip(loginHint);
      const email = loginHint && validEmail(loginHint) ? loginHint : provider === "google" ? "alex.demo@gmail.com" : "alex.demo@outlook.com";
      return createAccount(email, displayName ?? "", { provider: provider === "google" ? "gmail" : "outlook", auth: "oauth" });
    },
    async cancelOauth() {
      pendingOauth?.cancel();
    },
    async reauthOauth({ accountId }) {
      oauthGuard();
      const a = accounts.find((x) => x.id === accountId);
      if (!a) throw err("not_found", "Account not found.");
      await browserRoundTrip(a.email);
      a.status = "ok";
      emit({ type: "account_status", accountId: a.id, status: "ok" });
      return { ...a };
    },
    async updateAccount({ accountId, displayName, password, totpCode, config }) {
      await lat(300, 700);
      const a = accounts.find((x) => x.id === accountId);
      if (!a) throw err("not_found", "Account not found.");
      if (password !== undefined || config) {
        if (a.provider === "unlisted") {
          if (password !== undefined) unlistedAuth(a.email, password, totpCode);
        } else {
          if (password === "wrong") throw err("auth_failed", `The server rejected the sign-in for ${a.email}.`);
          if (password === "offline") throw err("network", "Could not reach the mail server.");
          if (config && (!config.imapHost || !config.smtpHost)) throw err("invalid_input", "Server settings are incomplete.");
        }
        a.status = "ok";
        emit({ type: "account_status", accountId: a.id, status: "ok" });
      }
      if (displayName !== undefined) a.displayName = displayName;
      return { ...a };
    },
    async removeAccount({ accountId }) {
      await lat();
      const i = accounts.findIndex((a) => a.id === accountId);
      if (i < 0) throw err("not_found", "Account not found.");
      accounts.splice(i, 1);
      for (let j = folders.length - 1; j >= 0; j--) if (folders[j]?.accountId === accountId) folders.splice(j, 1);
      for (const [id, m] of messages) if (m.detail.accountId === accountId) messages.delete(id);
    },
    async listAccounts() {
      await lat();
      return accounts.map((a) => ({ ...a }));
    },
    async listFolders({ accountId }) {
      await lat();
      recount();
      return folders.filter((f) => !accountId || f.accountId === accountId).map((f) => ({ ...f }));
    },
    async listMessages({ mailbox, cursor, limit }) {
      await lat();
      const list = [...messages.values()].map((m) => m.detail).filter((d) => inMailbox(d, mailbox));
      return page(list, cursor, limit);
    },
    async listThread({ threadId }) {
      await lat();
      return [...messages.values()].map((m) => m.detail).filter((d) => d.threadId === threadId).sort((a, b) => a.date.localeCompare(b.date)).map(summary);
    },
    async getMessage({ id }) {
      await lat();
      return render(detailOf(id));
    },
    async loadRemoteContent({ id }) {
      await lat();
      const m = detailOf(id);
      allowedRemote.add(id);
      return render(m);
    },
    async setFlags({ ids, unread, starred }) {
      await lat(30, 120);
      const ms = ids.map(detailOf);
      for (const m of ms) {
        if (unread !== undefined) m.detail.unread = unread;
        if (starred !== undefined) m.detail.starred = starred;
      }
      touched(ms);
    },
    async moveMessages({ ids, to }) {
      await lat(30, 160);
      const ms = ids.map(detailOf);
      for (const m of ms) {
        const target = "folderId" in to ? folders.find((f) => f.id === to.folderId) : folderFor(m.detail.accountId, to.role);
        if (!target) throw err("not_found", "That folder does not exist for this account.");
        if (target.accountId !== m.detail.accountId) throw err("invalid_input", "Messages cannot be moved to another account.");
        m.detail.folderId = target.id;
      }
      touched(ms);
    },
    async deleteMessages({ ids }) {
      await lat(30, 160);
      const ms = ids.map(detailOf);
      for (const m of ms) {
        if (roleOf(m.detail.folderId) === "trash") messages.delete(m.detail.id);
        else {
          const t = folderFor(m.detail.accountId, "trash");
          if (t) m.detail.folderId = t.id;
        }
      }
      touched(ms);
    },
    async search({ query, accountId, cursor, limit }) {
      await lat(80, 260);
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      if (terms.length === 0) return { items: [], nextCursor: null };
      const list = [...messages.values()]
        .filter((m) => !accountId || m.detail.accountId === accountId)
        .filter((m) => {
          const d = m.detail;
          const hay = `${d.subject} ${m.body} ${d.from.map((a) => `${a.name ?? ""} ${a.email}`).join(" ")} ${d.to.map((a) => a.email).join(" ")}`.toLowerCase();
          return terms.every((t) => hay.includes(t));
        })
        .map((m) => m.detail);
      return page(list, cursor, limit);
    },
    async saveDraft({ draft }) {
      await lat(80, 220);
      return storeDraft(draft);
    },
    async deleteDraft({ id }) {
      await lat(40, 120);
      const m = detailOf(id);
      if (roleOf(m.detail.folderId) !== "drafts") throw err("invalid_input", "That message is not a draft.");
      messages.delete(id);
      touched([m]);
    },
    async openExternal({ url }) {
      await lat(20, 60);
      if (!/^(https?:|mailto:)/i.test(url)) throw err("invalid_input", "Only web and mail links can be opened.");
      if (typeof window !== "undefined" && import.meta.env.MODE !== "test") window.open(url, "_blank", "noopener,noreferrer");
    },
    async send({ draft }) {
      await lat(700, 1500);
      if (draft.to.length + draft.cc.length + draft.bcc.length === 0) throw err("invalid_input", "Add at least one recipient.");
      if (draft.to.some((a) => a.email.startsWith("fail@"))) throw err("server", "The server refused the message: 550 5.7.1 recipient rejected.");
      if (draft.to.some((a) => a.email.startsWith("offline@"))) throw err("network", "Could not reach the outgoing mail server.");
      const acct = accounts.find((a) => a.id === draft.accountId);
      if (!acct) throw err("not_found", "Account not found.");
      if (draft.id) messages.delete(draft.id);
      const sent = folderFor(acct.id, "sent");
      if (sent) {
        const to = draft.to[0];
        insert(acct.id, { acc: "unlisted", role: "sent", ago: 0, from: [acct.displayName, acct.email], to: [to?.name ?? null, to?.email ?? ""], subject: draft.subject || "(no subject)", body: draft.text });
      }
      recount();
      emit({ type: "messages_changed", accountId: acct.id, folderIds: [folderFor(acct.id, "sent")?.id ?? "", folderFor(acct.id, "drafts")?.id ?? ""].filter(Boolean) });
    },
    async saveAttachment({ messageId, attachmentId }) {
      await lat(200, 500);
      const m = detailOf(messageId);
      if (!m.detail.attachments.some((a) => a.id === attachmentId)) throw err("not_found", "Attachment not found.");
    },
    async openAttachment({ messageId, attachmentId }) {
      await lat(150, 400);
      const m = detailOf(messageId);
      if (!m.detail.attachments.some((a) => a.id === attachmentId)) throw err("not_found", "Attachment not found.");
    },
    async syncNow({ accountId }) {
      await lat(50, 120);
      for (const a of accounts.filter((x) => !accountId || x.id === accountId)) {
        a.status = "syncing";
        emit({ type: "account_status", accountId: a.id, status: "syncing" });
        setTimeout(() => {
          a.status = "ok";
          a.lastSyncAt = new Date(now()).toISOString();
          emit({ type: "account_status", accountId: a.id, status: "ok" });
        }, opts.latency === 0 ? 0 : 1200);
      }
    },
    async subscribe(handler) {
      handlers.add(handler);
      return () => void handlers.delete(handler);
    },
    emit,
    deliver,
    dispose() {
      pendingOauth?.cancel();
      timers.forEach((t) => clearInterval(t));
      timers.clear();
      handlers.clear();
    },
  };

  /** The mock's unlisted API: rate limit, password, then 2FA, in the order the real API checks them. */
  function unlistedAuth(email: string, password: string, totpCode: string | undefined): void {
    const e = email.toLowerCase();
    if (e.includes("ratelimit"))
      throw { code: "rate_limited", message: "Too many sign-in attempts. Try again later.", retryAfterSeconds: RATE_LIMIT_SECONDS } satisfies AppError;
    if (password === "offline") throw err("network", "Could not reach unlistd.xyz.");
    if (password !== UNLISTED_PASSWORD) throw err("auth_failed", "The address or password is not right.");
    if (e.includes("2fa")) {
      if (!totpCode) throw err("totp_required", "A verification code is required.");
      if (totpCode !== UNLISTED_TOTP) throw err("totp_invalid", "That verification code is not valid.");
    }
  }

  /** The one in-flight OAuth browser round trip (the real engine also allows only one). */
  let pendingOauth: { cancel: () => void } | null = null;

  function oauthGuard(): void {
    if (opts.oauthUnavailable) throw err("oauth_unavailable", "Sign-in with this provider is not set up in this build.");
  }

  /** Simulates the user finishing (or abandoning) the provider page in the system browser. */
  function browserRoundTrip(loginHint: string | undefined): Promise<void> {
    pendingOauth?.cancel(); // starting again supersedes the previous attempt
    const delay = opts.oauthDelay ?? (opts.latency === 0 ? 30 : 2000);
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingOauth = null;
        if (loginHint?.toLowerCase().startsWith("denied@")) reject(err("oauth_denied", "Access was not granted."));
        else if (loginHint?.toLowerCase().startsWith("offline@")) reject(err("network", "Could not reach the sign-in service."));
        else resolve();
      }, delay);
      pendingOauth = {
        cancel: () => {
          clearTimeout(timer);
          pendingOauth = null;
          reject(err("oauth_cancelled", "Sign-in was cancelled."));
        },
      };
    });
  }

  function createAccount(email: string, displayName: string, over?: { provider: Provider; auth: NonNullable<Account["auth"]> }): Account {
    {
      if (accounts.some((a) => a.email.toLowerCase() === email.toLowerCase())) throw err("invalid_input", "This account is already added.");
      const preset = PRESETS[hostFromEmail(email)];
      const provider = over?.provider ?? preset?.provider ?? "custom";
      const acct: Account = {
        id: nid("acc"),
        email,
        displayName: displayName || email.split("@")[0] || email,
        provider,
        auth: over?.auth ?? (provider === "unlisted" ? "session" : "password"),
        color: PALETTE[accounts.length % PALETTE.length] ?? "hsl(200 85% 72%)",
        status: "syncing",
        lastSyncAt: null,
      };
      accounts.push(acct);
      makeFolders(acct.id);
      const sample: SeedMessage[] = [
        { acc: "unlisted", role: "inbox", ago: 8, from: ["Welcome", `no-reply@${hostFromEmail(email)}`], subject: "Welcome to your new mailbox", body: "Your account is connected.", unread: true },
        { acc: "unlisted", role: "inbox", ago: 400, from: ["Sam Carter", "sam@example.org"], subject: "Catching up", body: "Long time no see. Coffee next week?", unread: true },
        { acc: "unlisted", role: "inbox", ago: 2600, from: ["Team", "team@example.org"], subject: "Notes from Monday", body: "Notes attached." },
        { acc: "unlisted", role: "sent", ago: 3000, from: [acct.displayName, email], to: ["Sam Carter", "sam@example.org"], subject: "Re: Catching up", body: "Sounds good." },
      ];
      for (const s of sample) insert(acct.id, s);
      recount();
      const targets = folders.filter((f) => f.accountId === acct.id && f.total > 0);
      const steps = opts.latency === 0 ? 1 : 5;
      void (async () => {
        for (const f of targets) {
          for (let i = 1; i <= steps; i++) {
            await sleep(opts.latency === 0 ? 0 : 280);
            emit({ type: "sync_progress", accountId: acct.id, folderId: f.id, done: Math.round((f.total * i) / steps), total: f.total });
          }
        }
        acct.status = "ok";
        acct.lastSyncAt = new Date(now()).toISOString();
        emit({ type: "account_status", accountId: acct.id, status: "ok" });
        emit({ type: "messages_changed", accountId: acct.id, folderIds: targets.map((f) => f.id) });
      })();
      return { ...acct };
    }
  }

  function storeDraft(d: Draft): string {
    const acct = accounts.find((a) => a.id === d.accountId);
    if (!acct) throw err("not_found", "Account not found.");
    if (d.id && messages.has(d.id)) messages.delete(d.id);
    const to = d.to[0];
    const m = insert(acct.id, { acc: "unlisted", role: "drafts", ago: 0, from: [acct.displayName, acct.email], to: [to?.name ?? null, to?.email ?? ""], subject: d.subject || "(no subject)", body: d.text });
    if (d.id) {
      messages.delete(m.detail.id);
      m.detail.id = d.id;
      messages.set(d.id, m);
    }
    recount();
    return m.detail.id;
  }

  return backend;
}

let singleton: MockBackend | null = null;
export function getMockBackend(): MockBackend {
  const empty = typeof location !== "undefined" && new URLSearchParams(location.search).has("empty");
  singleton ??= createMockBackend({ empty });
  return singleton;
}
