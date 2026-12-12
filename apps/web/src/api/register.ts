import { api, ApiError } from "./client";
import type { SessionUser } from "./auth";

export interface RegisterConfig {
  open: boolean;
  /** Default domain (= domains[0]). */
  domain: string;
  /** Selectable mail domains, first = default. Absent on older servers: use [domain]. */
  domains?: string[];
  username: { min: number; max: number; pattern: string };
  password: { minLength: number };
  pow: { algorithm: "sha256-leading-zero-bits" };
}

export type UsernameReason = "taken" | "reserved" | "invalid";
export interface UsernameCheck {
  available: boolean;
  reason?: UsernameReason;
}

export interface PowChallengeResponse {
  challenge: string;
  difficulty: number;
  /** ISO string or epoch (seconds or milliseconds); see toMillis(). */
  expiresAt: string | number;
}

export interface RegisterInput {
  username: string;
  /** Omitted = the default domain. */
  domain?: string;
  password: string;
  acceptTerms: true;
  challenge: string;
  counter: number;
}

export interface RegisterResult {
  user: SessionUser;
  mailbox: { id: string; address: string };
  recoveryPhrase: string[];
}

export const registerConfigKey = ["auth", "register", "config"] as const;

export const fetchRegisterConfig = (signal?: AbortSignal) =>
  api<RegisterConfig>("/auth/register/config", { signal, skipUnauthenticatedHandler: true });

export const checkUsername = (u: string, domain: string, signal?: AbortSignal) =>
  api<UsernameCheck>(`/auth/register/username?u=${encodeURIComponent(u)}&d=${encodeURIComponent(domain)}`, {
    signal,
    skipUnauthenticatedHandler: true,
  });

export const fetchPowChallenge = (signal?: AbortSignal) =>
  api<PowChallengeResponse>("/auth/register/challenge", {
    method: "POST",
    signal,
    skipUnauthenticatedHandler: true,
  });

export const postRegister = (input: RegisterInput) =>
  api<RegisterResult>("/auth/register", { method: "POST", body: { ...input, counter: String(input.counter) }, skipUnauthenticatedHandler: true });

export const postRecover = (input: { login: string; recoveryPhrase: string[]; newPassword: string }) =>
  api<{ recoveryPhrase: string[] }>("/auth/recover", {
    method: "POST",
    // The API takes the phrase as one space-separated string (docs/API_MAIL.md "Registration").
    body: { ...input, recoveryPhrase: input.recoveryPhrase.join(" ") },
    skipUnauthenticatedHandler: true,
  });

export function toMillis(expiresAt: string | number): number {
  if (typeof expiresAt === "number") return expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
  const t = Date.parse(expiresAt);
  return Number.isNaN(t) ? Date.now() + 60_000 : t;
}

export const POW_RETRY_CODES = new Set(["pow_invalid", "pow_expired", "pow_reused"]);

export function registerErrorText(e: unknown): string {
  if (!(e instanceof ApiError)) return "Something went wrong. Try again.";
  if (e.isNetwork) return "Can't reach the server. Check your connection and try again.";
  switch (e.code) {
    case "registration_closed":
      return "Registration is closed right now.";
    case "invalid_username":
      return "That username isn't valid. Use letters, numbers and . _ -";
    case "invalid_domain":
      return "That domain isn't available any more. Pick one from the list.";
    case "username_taken":
      return "That username is already taken.";
    case "username_reserved":
      return "That username is reserved. Pick another one.";
    case "weak_password":
      return "That password is too weak. Use a longer, less predictable one.";
    case "terms_required":
      return "Accept the terms to create an account.";
    case "pow_invalid":
    case "pow_expired":
    case "pow_reused":
      return "The verification didn't go through. Try again.";
    case "upstream_unavailable":
      return "The mail system is unavailable right now. Try again in a few minutes.";
    default:
      return e.status >= 500
        ? "The server had a problem. Try again in a moment."
        : "Something went wrong. Try again.";
  }
}
