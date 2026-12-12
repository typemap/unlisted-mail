import { API_BASE, CSRF_HEADER, CSRF_HEADER_VALUE, notifyUnauthenticated } from "../../api/client";
import type { JmapRequest, JmapResponse, JmapSession, MethodCall, MethodResponse, UploadResult } from "./types";
import { USING } from "./types";

/** Gateway cap on method calls per request (packages/mail GATEWAY_LIMITS.maxMethodCalls). */
export const MAX_CALLS_PER_REQUEST = 16;
/** Gateway cap on `limit` for queries and on ids per Email/get. */
export const MAX_LIMIT = 200;

export type JmapErrorKind = "network" | "unauthenticated" | "request" | "method" | "server";

/** One error type for everything the JMAP layer can fail with. `network` means no answer at all (offline). */
export class JmapError extends Error {
  constructor(
    readonly kind: JmapErrorKind,
    /** Stable code: gateway rejection code, JMAP error type tail (e.g. "invalidArguments") or a local code. */
    readonly code: string,
    message: string,
    readonly status = 0,
    /** Seconds from the Retry-After header of a 429, when present. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "JmapError";
  }
  get isNetwork(): boolean {
    return this.kind === "network";
  }
}

/** Method responses of one or several requests, indexed by call id. */
export class Responses {
  constructor(private readonly byId: Map<string, MethodResponse>) {}

  /** Returns the arguments of a successful response; throws JmapError for a JMAP `error` response. */
  get<T = Record<string, unknown>>(callId: string, expected?: string): T {
    const r = this.byId.get(callId);
    if (!r) throw new JmapError("server", "missing_response", `No response for ${callId}`);
    const [name, args] = r;
    if (name === "error") {
      const type = typeof args["type"] === "string" ? args["type"] : "serverFail";
      const description = typeof args["description"] === "string" ? args["description"] : type;
      throw new JmapError("method", type, description);
    }
    if (expected && name !== expected) {
      throw new JmapError("server", "unexpected_response", `Expected ${expected}, got ${name}`);
    }
    return args as T;
  }

  /** Like get() but returns null instead of throwing for a method-level error or a missing response. */
  tryGet<T = Record<string, unknown>>(callId: string, expected?: string): T | null {
    try {
      return this.get<T>(callId, expected);
    } catch (e) {
      if (e instanceof JmapError && (e.kind === "method" || e.code === "missing_response")) return null;
      throw e;
    }
  }

  has(callId: string): boolean {
    return this.byId.has(callId);
  }

  static merge(parts: Responses[]): Responses {
    const merged = new Map<string, MethodResponse>();
    for (const p of parts) for (const [id, r] of p.byId) merged.set(id, r);
    return new Responses(merged);
  }
}

export interface JmapTransport {
  post(request: JmapRequest, signal?: AbortSignal): Promise<JmapResponse>;
  session(signal?: AbortSignal): Promise<JmapSession>;
}

export function parseRetryAfter(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  return Number(value);
}

async function readProblem(res: Response): Promise<{ code: string; message: string; retryAfter: number | null }> {
  const retryAfter = parseRetryAfter(res.headers.get("Retry-After"));
  let code = `http_${res.status}`;
  let message = `Request failed (${res.status})`;
  try {
    const body: unknown = await res.json();
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      // JMAP problem details (RFC 7807): { type: "urn:ietf:params:jmap:error:limit", detail }
      if (typeof b["type"] === "string") code = b["type"].split(/[:/]/).pop() ?? code;
      if (typeof b["detail"] === "string") message = b["detail"];
      // The Worker adds its own machine code to problem+json (unknown_account, sender_not_allowed, duplicate_submission...).
      if (typeof b["code"] === "string") code = b["code"];
      // Worker error envelope: { error: { code, message } }
      const e = b["error"];
      if (e && typeof e === "object") {
        const ee = e as Record<string, unknown>;
        if (typeof ee["code"] === "string") code = ee["code"];
        if (typeof ee["message"] === "string") message = ee["message"];
      }
    }
  } catch {
    /* non-JSON body: keep generic */
  }
  return { code, message, retryAfter };
}

/** Production transport: same-origin fetch to the Worker gateway with the CSRF header on POST. */
export const httpTransport: JmapTransport = {
  async post(request, signal) {
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/jmap`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          [CSRF_HEADER]: CSRF_HEADER_VALUE,
        },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify(request),
        signal: signal ?? null,
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      throw new JmapError("network", "network_error", "Could not reach the server");
    }
    if (!res.ok) {
      const p = await readProblem(res);
      if (res.status === 401) {
        notifyUnauthenticated();
        throw new JmapError("unauthenticated", p.code, p.message, 401);
      }
      throw new JmapError(res.status >= 500 ? "server" : "request", p.code, p.message, res.status, p.retryAfter);
    }
    try {
      return (await res.json()) as JmapResponse;
    } catch {
      throw new JmapError("server", "bad_response", "Unexpected response from the server", res.status);
    }
  },
  async session(signal) {
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/jmap/session`, {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal: signal ?? null,
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      throw new JmapError("network", "network_error", "Could not reach the server");
    }
    if (!res.ok) {
      const p = await readProblem(res);
      if (res.status === 401) {
        notifyUnauthenticated();
        throw new JmapError("unauthenticated", p.code, p.message, 401);
      }
      throw new JmapError("server", p.code, p.message, res.status);
    }
    return (await res.json()) as JmapSession;
  },
};

export class JmapClient {
  constructor(private readonly transport: JmapTransport = httpTransport) {}

  session(signal?: AbortSignal): Promise<JmapSession> {
    return this.transport.session(signal);
  }

  /** One HTTP request. Throws if it has more calls than the gateway accepts. */
  async request(calls: MethodCall[], signal?: AbortSignal): Promise<Responses> {
    if (calls.length > MAX_CALLS_PER_REQUEST) {
      throw new JmapError("request", "too_many_calls", `At most ${MAX_CALLS_PER_REQUEST} method calls per request`);
    }
    const res = await this.transport.post({ using: [...USING], methodCalls: calls }, signal);
    const byId = new Map<string, MethodResponse>();
    for (const r of res.methodResponses) byId.set(r[2], r);
    return new Responses(byId);
  }

  /**
   * Sends independent groups of calls, packing whole groups into requests of at most 16 calls.
   * Groups must not reference each other (back-references stay inside a group), and call ids must be
   * unique across all groups. Requests run in parallel; results are merged.
   */
  async batch(groups: MethodCall[][], signal?: AbortSignal): Promise<Responses> {
    const requests: MethodCall[][] = [];
    let current: MethodCall[] = [];
    for (const g of groups) {
      if (g.length > MAX_CALLS_PER_REQUEST) {
        throw new JmapError("request", "too_many_calls", "A call group is larger than one request");
      }
      if (current.length + g.length > MAX_CALLS_PER_REQUEST) {
        requests.push(current);
        current = [];
      }
      current.push(...g);
    }
    if (current.length) requests.push(current);
    const parts = await Promise.all(requests.map((r) => this.request(r, signal)));
    return Responses.merge(parts);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Blobs

export function downloadUrl(accountId: string, blobId: string, name: string): string {
  const safe = name.replace(/[/\\]/g, "_") || "attachment";
  return `${API_BASE}/jmap/download/${encodeURIComponent(accountId)}/${encodeURIComponent(blobId)}/${encodeURIComponent(safe)}`;
}

export function uploadUrl(accountId: string): string {
  return `${API_BASE}/jmap/upload/${encodeURIComponent(accountId)}`;
}

function uploadErrorText(status: number, code: string): string {
  if (status === 429) {
    return code === "too_many_uploads"
      ? "Too many uploads at once. Retry in a moment."
      : "Too many uploads in a short time. Retry in a moment.";
  }
  return `Upload failed (${status})`;
}

/** Raw body upload with progress. Rejects with JmapError; aborts via the signal. */
export function uploadBlob(
  accountId: string,
  file: Blob,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", uploadUrl(accountId));
    xhr.setRequestHeader(CSRF_HEADER, CSRF_HEADER_VALUE);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.setRequestHeader("Accept", "application/json");
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    xhr.onerror = () => reject(new JmapError("network", "network_error", "Upload failed: could not reach the server"));
    xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const body = JSON.parse(xhr.responseText) as Partial<UploadResult>;
          if (typeof body.blobId === "string") {
            resolve({ blobId: body.blobId, type: body.type ?? file.type, size: body.size ?? file.size });
            return;
          }
        } catch {
          /* fall through */
        }
        reject(new JmapError("server", "bad_response", "Unexpected upload response", xhr.status));
        return;
      }
      if (xhr.status === 401) notifyUnauthenticated();
      const tooBig = xhr.status === 413;
      let code = tooBig ? "too_large" : `http_${xhr.status}`;
      if (xhr.status === 429) {
        // problem+json `rate_limited` or `too_many_uploads`; keep the code when the body has one.
        code = "rate_limited";
        try {
          const b = JSON.parse(xhr.responseText) as { code?: unknown };
          if (typeof b.code === "string") code = b.code;
        } catch {
          /* keep the generic code */
        }
      }
      reject(
        new JmapError(
          xhr.status === 401 ? "unauthenticated" : "request",
          code,
          tooBig ? "The file is larger than the 25 MiB limit" : uploadErrorText(xhr.status, code),
          xhr.status,
          parseRetryAfter(xhr.getResponseHeader("Retry-After")),
        ),
      );
    };
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }
    xhr.send(file);
  });
}

/** Fetches a blob through the download route (used for inline images of the message itself). */
export async function fetchBlob(accountId: string, blobId: string, name: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(downloadUrl(accountId, blobId, name), { credentials: "same-origin", signal: signal ?? null });
  if (!res.ok) throw new JmapError("request", `http_${res.status}`, `Download failed (${res.status})`, res.status);
  return res.blob();
}
