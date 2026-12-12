import { estimateProgress, solve } from "./powCore";
import type { WorkerOut } from "./pow.worker";

export interface PowChallenge {
  challenge: string;
  difficulty: number;
}

export class PowCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "PowCancelled";
  }
}

/**
 * Solves a challenge in a Web Worker (main-thread, yielding fallback when Workers are unavailable).
 * Resolves with the counter; rejects with PowCancelled when the signal aborts.
 */
export function solveChallenge(
  c: PowChallenge,
  opts: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {},
): Promise<number> {
  const { signal, onProgress } = opts;
  if (signal?.aborted) return Promise.reject(new PowCancelled());

  if (typeof Worker === "undefined") {
    return solve(c.challenge, c.difficulty, {
      isCancelled: () => signal?.aborted === true,
      onProgress: (t) => onProgress?.(estimateProgress(t, c.difficulty)),
      yieldNow: () => new Promise((r) => setTimeout(r, 0)),
    }).then((n) => {
      if (n === null) throw new PowCancelled();
      return n;
    });
  }

  return new Promise<number>((resolve, reject) => {
    const worker = new Worker(new URL("./pow.worker.ts", import.meta.url), { type: "module" });
    const finish = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      worker.postMessage({ type: "cancel" });
      finish();
      reject(new PowCancelled());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (e: MessageEvent<WorkerOut>) => {
      const m = e.data;
      if (m.type === "progress") onProgress?.(estimateProgress(m.tried, c.difficulty));
      else if (m.type === "done") {
        finish();
        onProgress?.(1);
        resolve(m.counter);
      } else {
        finish();
        reject(new Error("pow_failed"));
      }
    };
    worker.onerror = () => {
      finish();
      reject(new Error("pow_failed"));
    };
    worker.postMessage({ type: "solve", challenge: c.challenge, difficulty: c.difficulty });
  });
}
