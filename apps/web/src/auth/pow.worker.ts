import { solve } from "./powCore";

/** Runs the proof-of-work off the main thread. Messages: {challenge, difficulty} in, progress/done out. */
export type WorkerIn = { type: "solve"; challenge: string; difficulty: number } | { type: "cancel" };
export type WorkerOut = { type: "progress"; tried: number } | { type: "done"; counter: number } | { type: "error" };

let cancelled = false;
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<WorkerIn>) => void) | null;
  postMessage: (m: WorkerOut) => void;
};

scope.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === "cancel") {
    cancelled = true;
    return;
  }
  cancelled = false;
  let lastPost = 0;
  solve(msg.challenge, msg.difficulty, {
    isCancelled: () => cancelled,
    onProgress: (tried) => {
      const now = Date.now();
      if (now - lastPost > 100) {
        lastPost = now;
        scope.postMessage({ type: "progress", tried });
      }
    },
    // Lets a queued "cancel" message run between batches.
    yieldNow: () => new Promise((r) => setTimeout(r, 0)),
  })
    .then((counter) => {
      if (counter !== null) scope.postMessage({ type: "done", counter });
    })
    .catch(() => scope.postMessage({ type: "error" }));
};
