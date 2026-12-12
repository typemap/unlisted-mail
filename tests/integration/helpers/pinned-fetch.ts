// fetch over node:https that trusts exactly the pinned dev certificate (the dev launcher trusts it for the real Worker).
// Streams the response body, so SSE and downloads behave like in the Worker. Test-only.
import https from "node:https";
import { Readable } from "node:stream";
import type { FetchLike } from "../../../packages/mail/src/index.js";

export function pinnedFetch(ca: Buffer): FetchLike {
  return (input, init) =>
    new Promise((resolve, reject) => {
      const url = new URL(input);
      const signal = init?.signal ?? undefined;
      if (signal?.aborted) return reject(signal.reason as Error);
      const req = https.request(
        {
          ca,
          host: url.hostname,
          port: url.port,
          path: url.pathname + url.search,
          method: init?.method ?? "GET",
          headers: Object.fromEntries(new Headers(init?.headers as ConstructorParameters<typeof Headers>[0])),
        },
        (res) => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const x of v) headers.append(k, x);
            else if (v !== undefined) headers.set(k, v);
          }
          const status = res.statusCode ?? 0;
          const empty = status === 204 || status === 304;
          if (empty) res.resume();
          resolve(new Response(empty ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>), { status, headers }));
        },
      );
      req.on("error", reject);
      signal?.addEventListener("abort", () => req.destroy(signal.reason as Error), { once: true });
      const body = init?.body;
      if (typeof body === "string") req.write(body);
      else if (body instanceof ArrayBuffer) req.write(Buffer.from(body));
      else if (ArrayBuffer.isView(body)) req.write(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
      req.end();
    });
}
