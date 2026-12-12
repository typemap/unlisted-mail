// SSE relay (F-11). One upstream EventSource per mailbox is merged into a single stream for the browser. State changes
// are re-keyed from Stalwart account ids to mailbox ids. A heartbeat re-validates the session; if it ended (or cannot
// be checked) the stream is closed. The client falls back to `*/changes` polling.
import { isRecord } from "../http.js";

export interface RelaySource {
  mailboxId: string;
  stalwartAccountId: string;
  /** Opens the upstream EventSource (status 200 + body). Must honour `signal`. */
  open(signal: AbortSignal): Promise<Response>;
}

export interface RelayOptions {
  sources: readonly RelaySource[];
  heartbeatMs: number;
  /** Called on every heartbeat. False (or a throw) closes the stream: fail closed. */
  stillValid(): Promise<boolean>;
  /** First reconnect delay; doubles up to 30 s. */
  reconnectMs?: number;
  /** Called exactly once when the stream ends (consumer left, session ended). */
  onClose?: () => void;
}

interface SseEvent {
  event: string;
  data: string;
}

/** Minimal SSE parser: yields complete events from a byte stream. */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > 1_048_576) return; // a single event this large is not from Stalwart
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith(":")) continue;
          const sep = line.indexOf(":");
          const field = sep === -1 ? line : line.slice(0, sep);
          const val = sep === -1 ? "" : line.slice(sep + 1).replace(/^ /, "");
          if (field === "event") event = val;
          else if (field === "data") data.push(val);
        }
        if (data.length > 0) yield { event, data: data.join("\n") };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

export function createEventRelay(opts: RelayOptions): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const abort = new AbortController();
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    abort.abort();
    opts.onClose?.();
    try {
      controllerRef?.close();
    } catch {
      /* already closed by the consumer */
    }
  };
  const send = (text: string): void => {
    if (closed) return;
    try {
      controllerRef?.enqueue(encoder.encode(text));
    } catch {
      close();
    }
  };

  async function pump(source: RelaySource): Promise<void> {
    let delay = opts.reconnectMs ?? 1000;
    while (!closed) {
      try {
        const res = await source.open(abort.signal);
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          await res.body?.cancel().catch(() => undefined);
          send(`event: unavailable\ndata: ${JSON.stringify({ mailboxId: source.mailboxId })}\n\n`);
          return; // the key or account is gone: retrying cannot help
        }
        if (res.status !== 200 || !res.body) throw new Error("upstream status");
        delay = opts.reconnectMs ?? 1000;
        for await (const evt of parseSse(res.body)) {
          if (closed) return;
          if (evt.event !== "state") continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(evt.data);
          } catch {
            continue;
          }
          const changed = isRecord(parsed) && isRecord(parsed["changed"]) ? parsed["changed"][source.stalwartAccountId] : undefined;
          if (!isRecord(changed)) continue;
          send(`event: state\ndata: ${JSON.stringify({ "@type": "StateChange", changed: { [source.mailboxId]: changed } })}\n\n`);
        }
      } catch {
        if (closed) return;
      }
      if (closed) return;
      await sleep(delay, abort.signal);
      delay = Math.min(delay * 2, 30_000);
    }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      send(": connected\n\n");
      timer = setInterval(() => {
        void (async () => {
          const ok = await opts.stillValid().catch(() => false);
          if (!ok) {
            send('event: closed\ndata: {"reason":"session_ended"}\n\n');
            close();
          } else send(": ping\n\n");
        })();
      }, opts.heartbeatMs);
      for (const source of opts.sources) void pump(source);
    },
    cancel() {
      close();
    },
  });
}
