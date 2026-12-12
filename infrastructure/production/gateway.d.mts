import type { Server } from "node:http";

export const GATEWAY_HEADER: string;
export const MIN_SECRET_LENGTH: number;
export function secretsEqual(candidate: string | undefined, expectedDigest: Buffer): boolean;
export function isAllowed(method: string, rawUrl: string): boolean;
export function createGateway(opts: {
  secret: string;
  upstreamHost: string;
  upstreamPort: number;
  maxBodyBytes?: number;
  idleTimeoutMs?: number;
  quiet?: boolean;
  argon2?: { maxConcurrent?: number; maxQueue?: number; memBudgetKiB?: number; queueWaitMs?: number };
  argon2JobTimeoutMs?: number;
}): Server & { stats: Record<string, number>; limiter: { readonly inFlight: number; readonly queued: number } };
export const ARGON2_FLOOR: { m: number; t: number; p: number };
export const ARGON2_CEIL: { m: number; t: number; p: number };
export const ARGON2_BODY_MAX: number;
export const argon2Supported: boolean;
export function parsePhc(phc: string): { params: { m: number; t: number; p: number }; salt: Buffer; hash: Buffer } | null;
export function createLimiter(opts?: { maxConcurrent?: number; maxQueue?: number; memBudgetKiB?: number; queueWaitMs?: number }): {
  acquire(kib: number): Promise<(() => void) | null>;
  readonly inFlight: number;
  readonly queued: number;
};
