import { useCallback, useEffect, useRef, useState } from "react";
import { fetchPowChallenge, toMillis } from "../api/register";
import { PowCancelled, solveChallenge } from "./pow";

export interface PowTicket {
  challenge: string;
  counter: number;
  expiresAt: number;
}

export type PowStatus = "idle" | "solving" | "ready" | "failed";

const SAFETY_MS = 5_000;

/**
 * Fetches a challenge and solves it in the background so the proof is ready by the time the user submits.
 * `obtain()` returns a fresh ticket (reusing a running or finished job); `discard()` drops a ticket the
 * server rejected so the next `obtain()` starts over.
 */
export function usePowTicket() {
  const [status, setStatus] = useState<PowStatus>("idle");
  const [progress, setProgress] = useState(0);
  const job = useRef<{ promise: Promise<PowTicket>; abort: AbortController } | null>(null);
  const ticket = useRef<PowTicket | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      job.current?.abort.abort();
    };
  }, []);

  const begin = useCallback((): Promise<PowTicket> => {
    job.current?.abort.abort();
    ticket.current = null;
    const abort = new AbortController();
    setStatus("solving");
    setProgress(0);
    const promise = (async () => {
      const c = await fetchPowChallenge(abort.signal);
      const counter = await solveChallenge(c, {
        signal: abort.signal,
        onProgress: (f) => alive.current && !abort.signal.aborted && setProgress(f),
      });
      const t: PowTicket = { challenge: c.challenge, counter, expiresAt: toMillis(c.expiresAt) };
      if (alive.current && !abort.signal.aborted) {
        ticket.current = t;
        setStatus("ready");
        setProgress(1);
      }
      return t;
    })();
    promise.catch((e: unknown) => {
      if (e instanceof PowCancelled || (e instanceof DOMException && e.name === "AbortError")) return;
      if (job.current?.abort === abort) {
        job.current = null;
        if (alive.current) setStatus("failed");
      }
    });
    job.current = { promise, abort };
    return promise;
  }, []);

  const obtain = useCallback((): Promise<PowTicket> => {
    const t = ticket.current;
    const running = job.current && !job.current.abort.signal.aborted;
    // Reuse a job that is still solving, or one whose ticket has not expired.
    if (running && (t === null || t.expiresAt - SAFETY_MS > Date.now())) return job.current!.promise;
    return begin();
  }, [begin]);

  const discard = useCallback(() => {
    ticket.current = null;
    job.current = null;
    setStatus("idle");
    setProgress(0);
  }, []);

  const cancel = useCallback(() => {
    job.current?.abort.abort();
    job.current = null;
    ticket.current = null;
    setStatus("idle");
    setProgress(0);
  }, []);

  /** Starts solving if nothing is running or ready (used as soon as the form is valid). */
  const warm = useCallback(() => {
    if (job.current && !job.current.abort.signal.aborted) {
      const t = ticket.current;
      if (!t || t.expiresAt - SAFETY_MS > Date.now()) return;
    }
    void begin().catch(() => undefined);
  }, [begin]);

  return { status, progress, obtain, discard, cancel, warm };
}
