import { leadingZeroBits } from "../auth/powCore";
import type { Handler } from "./api";
import { err, sessionFixture } from "./api";

/**
 * In-memory contract double for the self-registration endpoints, usable with stubApi().
 * It really verifies the proof-of-work (SHA-256 leading zero bits) at a low difficulty so tests stay fast.
 */

const WORDS = [
  "amber", "bridge", "candle", "delta", "ember", "forest", "garden", "harbor", "island", "jungle", "kernel", "lantern",
  "meadow", "nectar", "orchid", "pebble", "quartz", "river", "saddle", "thunder", "umbra", "velvet", "willow", "yonder",
];

export const DEFAULT_DOMAINS = [
  "unlistd.xyz", "bloodwall.fun", "crimeteam.co", "cuturself.lol", "doxer.vip",
  "e-girl.wtf", "feds.ceo", "larper.vip", "popstar.bio",
];

export interface FakeAuthOptions {
  open?: boolean;
  /** Mail domains offered at sign-up, first = default. */
  domains?: string[];
  /** Omit `domains` from the config, like a server that predates multi-domain. */
  legacyConfig?: boolean;
  difficulty?: number;
  taken?: string[];
  reserved?: string[];
  /** Number of upcoming registrations to answer with pow_expired (exercises the automatic retry). */
  failPowTimes?: number;
  /** Answer registration with 429 + Retry-After. */
  rateLimitSeconds?: number;
}

export interface FakeAuth {
  handler: Handler;
  accounts: Map<string, { password: string; phrase: string[] }>;
  /** Live list of accepted domains; mutate to simulate the server list changing. */
  domains: string[];
  challengesIssued: () => number;
  isLoggedIn: () => boolean;
}


export function createFakeAuth(opts: FakeAuthOptions = {}): FakeAuth {
  const domains = [...(opts.domains ?? DEFAULT_DOMAINS)];
  const difficulty = opts.difficulty ?? 8;
  const accounts = new Map<string, { password: string; phrase: string[] }>();
  const challenges = new Map<string, { used: boolean }>();
  let issued = 0;
  let phraseSeed = 0;
  let loggedIn = false;
  let failPow = opts.failPowTimes ?? 0;

  const nextPhrase = () => {
    const start = (phraseSeed++ * 5) % WORDS.length;
    return Array.from({ length: 12 }, (_, i) => WORDS[(start + i * 2) % WORDS.length]!);
  };

  const handler: Handler = async (c) => {
    const url = new URL(`http://x${c.path}`);
    const path = url.pathname;
    const body = (c.body ?? {}) as Record<string, unknown>;

    if (path === "/auth/session") {
      return loggedIn ? Response.json(sessionFixture({ user: { id: "u2", login: "me@unlistd.xyz", role: "user" } })) : err(401, "unauthenticated");
    }
    if (path === "/auth/register/config" && c.method === "GET") {
      return Response.json({
        open: opts.open ?? true,
        domain: domains[0],
        ...(opts.legacyConfig ? {} : { domains }),
        username: { min: 3, max: 32, pattern: "^[a-z0-9]+(?:[._-][a-z0-9]+)*$" },
        password: { minLength: 12 },
        pow: { algorithm: "sha256-leading-zero-bits" },
      });
    }
    if (path === "/auth/register/username") {
      const u = (url.searchParams.get("u") ?? "").toLowerCase();
      const d = url.searchParams.get("d") ?? domains[0]!;
      if (!domains.includes(d)) return err(400, "invalid_domain");
      if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(u) || u.length < 3 || u.length > 32) {
        return Response.json({ available: false, reason: "invalid" });
      }
      if (opts.reserved?.includes(u)) return Response.json({ available: false, reason: "reserved" });
      if (opts.taken?.includes(u) || accounts.has(`${u}@${d}`)) {
        return Response.json({ available: false, reason: "taken" });
      }
      return Response.json({ available: true });
    }
    if (path === "/auth/register/challenge" && c.method === "POST") {
      const challenge = `ch-${++issued}-${Math.random().toString(36).slice(2)}`;
      challenges.set(challenge, { used: false });
      return Response.json({ challenge, difficulty, expiresAt: new Date(Date.now() + 120_000).toISOString() });
    }
    if (path === "/auth/register" && c.method === "POST") {
      if (!(opts.open ?? true)) return err(403, "registration_closed");
      if (opts.rateLimitSeconds) return err(429, "rate_limited", { "Retry-After": String(opts.rateLimitSeconds) });
      // Mirrors the API's strict zod body (apps/worker/src/routes/register.ts): counter is a decimal string.
      if (typeof body.counter !== "string" || typeof body.challenge !== "string") return err(400, "invalid_request");
      const username = String(body.username ?? "");
      const domain = body.domain === undefined ? domains[0]! : String(body.domain);
      if (!domains.includes(domain)) return err(400, "invalid_domain");
      const password = String(body.password ?? "");
      if (body.acceptTerms !== true) return err(400, "terms_required");
      if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(username) || username.length < 3) return err(400, "invalid_username");
      if (opts.reserved?.includes(username)) return err(409, "username_reserved");
      if (opts.taken?.includes(username) || accounts.has(`${username}@${domain}`)) return err(409, "username_taken");
      if (password.length < 12) return err(400, "weak_password");
      const ch = challenges.get(String(body.challenge));
      if (!ch) return err(400, "pow_invalid");
      if (ch.used) return err(400, "pow_reused");
      ch.used = true;
      if (failPow > 0) {
        failPow--;
        return err(400, "pow_expired");
      }
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`${String(body.challenge)}:${String(body.counter)}`),
      );
      if (leadingZeroBits(new Uint8Array(digest)) < difficulty) return err(400, "pow_invalid");
      const address = `${username}@${domain}`;
      const phrase = nextPhrase();
      accounts.set(address, { password, phrase });
      loggedIn = true;
      return Response.json(
        { user: { id: "u2", login: address, role: "user" }, mailbox: { id: "m1", address }, recoveryPhrase: phrase },
        { status: 201 },
      );
    }
    if (path === "/auth/recover" && c.method === "POST") {
      const acc = accounts.get(String(body.login));
      const given = typeof body.recoveryPhrase === "string" ? body.recoveryPhrase.trim().split(/\s+/) : [];
      if (!acc || given.join(" ") !== acc.phrase.join(" ")) return err(401, "invalid_recovery");
      if (String(body.newPassword ?? "").length < 12) return err(400, "weak_password");
      acc.password = String(body.newPassword);
      acc.phrase = nextPhrase();
      loggedIn = false;
      return Response.json({ recoveryPhrase: acc.phrase });
    }
    if (path === "/auth/login" && c.method === "POST") {
      const acc = accounts.get(String(body.login));
      if (!acc || acc.password !== body.password) return err(401, "invalid_credentials");
      loggedIn = true;
      return Response.json({ user: { id: "u2", login: String(body.login), role: "user" } });
    }
    return err(404, "not_found");
  };

  return { handler, accounts, domains, challengesIssued: () => issued, isLoggedIn: () => loggedIn };
}
