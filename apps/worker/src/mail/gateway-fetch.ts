// Every request to the production Stalwart carries a shared secret header that the VPS reverse proxy checks in
// constant time before anything reaches Stalwart. Stalwart's own API key stays the second factor. Never logged.
import type { FetchLike } from "@pm/mail";

export const GATEWAY_HEADER = "X-PM-Gateway";
export const GATEWAY_SECRET_MIN_LENGTH = 32;

/** True when a configured secret is long enough to be worth sending (a short one is a configuration mistake). */
export const isUsableGatewaySecret = (secret: string): boolean => secret.length >= GATEWAY_SECRET_MIN_LENGTH && /^[\x21-\x7e]+$/.test(secret);

/**
 * Wraps `base` (or the global fetch) so that every call carries the gateway header. Without a secret (local development,
 * where Stalwart is reached directly) `base` is returned unchanged.
 */
export function withGatewayHeader(base: FetchLike | undefined, secret: string | undefined): FetchLike | undefined {
  if (!secret) return base;
  const inner: FetchLike = base ?? ((input, init) => fetch(input, init));
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(GATEWAY_HEADER, secret);
    return inner(input, { ...init, headers });
  };
}
