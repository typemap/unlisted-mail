import type { FakeJmapServer } from "./fakeJmap";

/** A fetch() that talks to the fake gateway. Paths under /api/v1 only; everything else 404s. */
export function fakeFetch(server: FakeJmapServer): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, "").replace(/^\/api\/v1/, "");
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = typeof init.body === "string" || init.body instanceof Uint8Array ? init.body : undefined;
    const method = (init.method ?? "GET").toUpperCase();
    const r = await server.handleHttp(method, path, headers, body);
    return new Response(r.body as BodyInit, { status: r.status, headers: r.headers });
  }) as typeof fetch;
}
