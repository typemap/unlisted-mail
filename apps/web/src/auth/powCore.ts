/**
 * Proof-of-work core, shared by the Web Worker and the main-thread fallback.
 * Contract: the smallest decimal `counter` such that SHA-256(`${challenge}:${counter}`) has at least
 * `difficulty` leading zero bits.
 */

export type Digest = (data: Uint8Array) => Promise<ArrayBuffer>;

export const BATCH = 1024;

export function leadingZeroBits(bytes: Uint8Array): number {
  let bits = 0;
  for (const b of bytes) {
    if (b === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(b) - 24;
    break;
  }
  return bits;
}

export interface SolveOptions {
  digest?: Digest;
  /** Called after every batch with the number of hashes tried so far. */
  onProgress?: (tried: number) => void;
  isCancelled?: () => boolean;
  /** Lets the main-thread fallback yield to the event loop between batches. */
  yieldNow?: () => Promise<void>;
}

const subtleDigest: Digest = (data) => crypto.subtle.digest("SHA-256", data as BufferSource);

/** Resolves to the counter, or null if cancelled. */
export async function solve(
  challenge: string,
  difficulty: number,
  opts: SolveOptions = {},
): Promise<number | null> {
  const digest = opts.digest ?? subtleDigest;
  const enc = new TextEncoder();
  const prefix = `${challenge}:`;
  let start = 0;
  for (;;) {
    if (opts.isCancelled?.()) return null;
    const batch: Promise<ArrayBuffer>[] = [];
    for (let i = 0; i < BATCH; i++) batch.push(digest(enc.encode(prefix + String(start + i))));
    const results = await Promise.all(batch);
    // Batches ascend and results are scanned in order, so the first hit is the smallest counter.
    for (let i = 0; i < results.length; i++) {
      if (leadingZeroBits(new Uint8Array(results[i]!)) >= difficulty) return start + i;
    }
    start += BATCH;
    opts.onProgress?.(start);
    if (opts.yieldNow) await opts.yieldNow();
  }
}

/** Rough share of the expected work already done (the work is geometric, so this is an estimate). */
export function estimateProgress(tried: number, difficulty: number): number {
  const expected = 2 ** Math.max(0, difficulty);
  return Math.min(0.97, tried / expected);
}
