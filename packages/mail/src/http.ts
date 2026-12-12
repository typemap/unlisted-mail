// Minimal JMAP-over-HTTP transport for Stalwart. fetch only (Workers compatible); never logs or echoes secrets.
import { StalwartError } from "./errors.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const JMAP_CORE = "urn:ietf:params:jmap:core";
export const STALWART_MGMT = "urn:stalwart:jmap";

export interface TransportOptions {
  /** Base URL of Stalwart, for example `https://127.0.0.1:18443`. */
  baseUrl: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: FetchLike;
  timeoutMs?: number;
}

export interface Transport {
  /** Full Authorization header value (`Bearer ...` / `Basic ...`). Never logged. */
  jmap(authorization: string, methodCalls: unknown[], using?: string[]): Promise<MethodResponse[]>;
  session(authorization: string): Promise<SessionInfo>;
}

export type MethodResponse = [name: string, args: Record<string, unknown>, callId: string];

export interface SessionInfo {
  primaryAccounts: Record<string, string>;
}

export function createTransport(opts: TransportOptions): Transport {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? 20_000;

  async function send(authorization: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "manual",
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new StalwartError(timedOut ? "timeout" : "unreachable", timedOut ? "Stalwart request timed out" : "Stalwart is unreachable", {}, { cause: e });
    }
    if (res.status === 401) throw new StalwartError("unauthorized", "Stalwart rejected the credential", { status: 401 });
    if (res.status === 403) throw new StalwartError("forbidden", "Stalwart refused the request", { status: 403 });
    if (res.status !== 200) throw new StalwartError("http_error", `Stalwart returned HTTP ${res.status}`, { status: res.status });
    try {
      return (await res.json()) as unknown;
    } catch (e) {
      throw new StalwartError("invalid_response", "Stalwart returned a non-JSON body", { status: 200 }, { cause: e });
    }
  }

  return {
    async session(authorization) {
      const json = await send(authorization, "/jmap/session");
      const primary = isRecord(json) ? json["primaryAccounts"] : undefined;
      if (!isRecord(primary)) throw new StalwartError("invalid_response", "Stalwart session has no primaryAccounts");
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(primary)) if (typeof v === "string") out[k] = v;
      return { primaryAccounts: out };
    },
    async jmap(authorization, methodCalls, using = [JMAP_CORE, STALWART_MGMT]) {
      const json = await send(authorization, "/jmap/", { using, methodCalls });
      const responses = isRecord(json) ? json["methodResponses"] : undefined;
      if (!Array.isArray(responses)) throw new StalwartError("invalid_response", "Stalwart JMAP response has no methodResponses");
      return responses.map((r): MethodResponse => {
        if (!Array.isArray(r) || typeof r[0] !== "string" || !isRecord(r[1]) || typeof r[2] !== "string") {
          throw new StalwartError("invalid_response", "Malformed JMAP method response");
        }
        return [r[0], r[1], r[2]];
      });
    },
  };
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** One method call. Throws a typed error if the server answers with a JMAP error; the payload is never echoed. */
export async function callOne(
  transport: Transport,
  authorization: string,
  method: string,
  args: Record<string, unknown>,
  using?: string[],
): Promise<Record<string, unknown>> {
  const [first] = await transport.jmap(authorization, [[method, args, "c0"]], using);
  if (!first) throw new StalwartError("invalid_response", "Stalwart returned no method response");
  const [name, payload] = first;
  if (name === "error") {
    const type = typeof payload["type"] === "string" ? payload["type"] : "unknown";
    throw new StalwartError(type === "forbidden" ? "forbidden" : "method_error", `${method} failed: ${type}`, { jmapType: type });
  }
  return payload;
}

/** Throws unless every created/updated/destroyed item succeeded. Error text carries the JMAP error type only. */
export function assertSetOk(method: string, res: Record<string, unknown>): void {
  for (const key of ["notCreated", "notUpdated", "notDestroyed"] as const) {
    const failures = res[key];
    if (!isRecord(failures)) continue;
    for (const failure of Object.values(failures)) {
      const type = isRecord(failure) && typeof failure["type"] === "string" ? failure["type"] : "unknown";
      throw new StalwartError(type === "forbidden" ? "forbidden" : "method_error", `${method} rejected: ${type}`, { jmapType: type });
    }
  }
}
