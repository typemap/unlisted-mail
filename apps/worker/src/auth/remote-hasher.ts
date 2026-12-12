// Argon2id on the Cloudflare free plan costs ~900 ms CPU against a 10 ms limit, so production hashes and verifies on
// the VPS gateway (infrastructure/production/gateway.mjs) over the same TLS + X-PM-Gateway path the mail traffic uses.
// The Worker still normalizes (NFKC), enforces the policy and the parameter floor, parses stored hashes and decides rehashing;
// the gateway only runs the memory-hard function. FAIL CLOSED: every failure (network, timeout, non-200, busy, malformed answer)
// throws ApiError 503 `hasher_unavailable`. There is no fallback to in-process Argon2 and an error is never an "ok".
import { parsePhc, type PasswordHasher, type PasswordParams } from "@pm/auth";
import type { FetchLike } from "@pm/mail";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";
import { GATEWAY_HEADER, isUsableGatewaySecret } from "../mail/gateway-fetch.js";

export const HASHER_TIMEOUT_MS = 12_000;

const unavailable = (): ApiError => new ApiError(503, "hasher_unavailable", "Service temporarily unavailable", { "Retry-After": "5" });

export interface RemoteHasherOptions {
  /** Base URL of the gateway (the same host as STALWART_URL). Must be https except for loopback (tests, local gateway). */
  baseUrl: string;
  secret: string;
  fetch?: FetchLike | undefined;
  timeoutMs?: number;
}

const isLoopback = (host: string): boolean => host === "127.0.0.1" || host === "localhost" || host === "[::1]";

export function createRemoteHasher(options: RemoteHasherOptions): PasswordHasher {
  let base: URL;
  try {
    base = new URL(options.baseUrl);
  } catch {
    throw unavailable();
  }
  if (base.protocol !== "https:" && !(base.protocol === "http:" && isLoopback(base.hostname))) throw unavailable(); // never send the secret in clear text
  if (!isUsableGatewaySecret(options.secret)) throw unavailable();
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? HASHER_TIMEOUT_MS;

  async function call(path: "hash" | "verify", payload: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(new URL(`/internal/argon2/${path}`, base).toString(), {
        method: "POST",
        redirect: "manual",
        headers: { [GATEWAY_HEADER]: options.secret, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw unavailable();
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      throw unavailable();
    }
    try {
      return await res.json();
    } catch {
      throw unavailable();
    }
  }

  return {
    async hash(normalizedPassword: string, params: PasswordParams): Promise<string> {
      const answer = (await call("hash", { password: normalizedPassword, params: { m: params.m, t: params.t, p: params.p } })) as { phc?: unknown } | null;
      const phc = answer?.phc;
      if (typeof phc !== "string") throw unavailable();
      // The gateway must have honoured exactly the requested parameters; anything else is treated as a broken gateway.
      const parsed = parsePhc(phc);
      if (!parsed || parsed.params.m !== params.m || parsed.params.t !== params.t || parsed.params.p !== params.p || parsed.hash.length !== 32) throw unavailable();
      return phc;
    },
    async verify(normalizedPassword: string, phc: string): Promise<boolean> {
      const answer = (await call("verify", { password: normalizedPassword, phc })) as { ok?: unknown } | null;
      if (typeof answer?.ok !== "boolean") throw unavailable();
      return answer.ok;
    },
  };
}

/**
 * The hasher selected by `PASSWORD_HASHER`: unset or `local` -> undefined (in-process, tests and local development);
 * `gateway` -> remote. Any other value, or a missing/unusable gateway URL or secret, is a configuration error and fails closed.
 */
export function selectPasswordHasher(env: Pick<Env, "PASSWORD_HASHER" | "STALWART_URL" | "STALWART_GATEWAY_SECRET">, fetchImpl?: FetchLike): PasswordHasher | undefined {
  const mode = (env.PASSWORD_HASHER ?? "local").trim().toLowerCase();
  if (mode === "" || mode === "local") return undefined;
  if (mode !== "gateway") throw unavailable();
  if (!env.STALWART_URL || !env.STALWART_GATEWAY_SECRET) throw unavailable();
  return createRemoteHasher({ baseUrl: env.STALWART_URL, secret: env.STALWART_GATEWAY_SECRET, fetch: fetchImpl });
}
