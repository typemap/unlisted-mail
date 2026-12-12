/** Typed error for every failed API call. status 0 = the request never got an answer. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Seconds from the Retry-After header (429), when present and valid. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export const CSRF_HEADER = "X-Requested-With";
export const CSRF_HEADER_VALUE = "private-mail";

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** "/api/v1" in dev, "/mail/api/v1" in the embed build (Vite base "/mail/"). BASE_URL always ends with a slash. */
export const API_BASE = `${import.meta.env.BASE_URL}api/v1`;

let onUnauthenticated: (() => void) | null = null;
/** The auth gate registers here so any expired session sends the user back to the login screen. */
export function setUnauthenticatedHandler(fn: (() => void) | null): void {
  onUnauthenticated = fn;
}

/** For transports that do not go through api() (JMAP, uploads): a 401 means the session is gone. */
export function notifyUnauthenticated(): void {
  onUnauthenticated?.();
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  return Number(value);
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal | undefined;
  /** Login failures are expected 401s and must not bounce the user to the login screen. */
  skipUnauthenticatedHandler?: boolean | undefined;
}

export async function api<T = undefined>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (UNSAFE.has(method)) headers[CSRF_HEADER] = CSRF_HEADER_VALUE;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
      body: opts.body === undefined ? null : JSON.stringify(opts.body),
      signal: opts.signal ?? null,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiError(0, "network_error", "Could not reach the server");
  }

  if (res.ok) {
    if (res.status === 204) return undefined as T;
    try {
      return (await res.json()) as T;
    } catch {
      throw new ApiError(res.status, "bad_response", "Unexpected response from the server");
    }
  }

  let code = "unknown_error";
  let message = `Request failed (${res.status})`;
  try {
    const body: unknown = await res.json();
    if (body && typeof body === "object" && "error" in body) {
      const err = (body as { error: { code?: unknown; message?: unknown } }).error;
      if (typeof err?.code === "string") code = err.code;
      if (typeof err?.message === "string") message = err.message;
    }
  } catch {
    /* non-JSON error body: keep the generic code */
  }
  if (res.status === 401 && code === "unauthenticated" && !opts.skipUnauthenticatedHandler) {
    onUnauthenticated?.();
  }
  throw new ApiError(res.status, code, message, parseRetryAfter(res.headers.get("Retry-After")));
}
