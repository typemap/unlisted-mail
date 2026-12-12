import { API_BASE } from "./client";

export type HealthResult = { reachable: true; ok: boolean } | { reachable: false };

/**
 * Calls the Worker health endpoint, which answers only `{"status":"ok"}`. The HTTP status carries the verdict;
 * the body is read only to tell our API apart from something else that answered (a proxy error page).
 */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthResult> {
  try {
    const res = await fetch(`${API_BASE}/health`, { signal: signal ?? null, cache: "no-store" });
    try {
      const body: unknown = await res.json();
      if (!body || typeof body !== "object") return { reachable: false };
    } catch {
      return { reachable: false }; // not JSON: something other than our API answered
    }
    return { reachable: true, ok: res.ok };
  } catch {
    return { reachable: false };
  }
}
