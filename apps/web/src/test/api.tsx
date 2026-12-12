import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { vi } from "vitest";
import type { SessionInfo } from "../api/auth";

export interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
  credentials: RequestCredentials | undefined;
}
export type Handler = (call: Call) => Response | Promise<Response> | undefined;

export const err = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { code, message: code } }, { status, headers });

export const sessionFixture = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  user: { id: "u1", login: "admin@example.test", role: "admin" },
  device: { id: "d1", label: "Edge on Windows", userAgentFamily: "Edge" },
  session: {
    id: "s1",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-08T00:00:00.000Z",
    recentAuth: true,
  },
  totpEnabled: false,
  ...over,
});

/** Stubs global fetch. `handler` answers API calls; health is answered here. */
export function stubApi(handler: Handler): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const path = String(url).replace("/api/v1", "");
    const call: Call = {
      method: init.method ?? "GET",
      path,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      headers: (init.headers ?? {}) as Record<string, string>,
      credentials: init.credentials,
    };
    if (path === "/health") return Response.json({ status: "ok" });
    calls.push(call);
    return handler(call) ?? err(404, "not_found");
  });
  return calls;
}

export function renderWithClient(ui: ReactElement, client = new QueryClient()) {
  return { client, ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>) };
}
