import type { Page, Route } from "@playwright/test";
import { FakeJmapServer } from "../src/mail/testing/fakeJmap";
import { seedFake } from "../src/mail/testing/seed";

/**
 * Routes /api/v1 to the in-memory contract double (src/mail/testing/fakeJmap.ts) so the UI can be exercised
 * without the Worker. Auth endpoints are answered here too.
 */

export interface Gateway {
  server: FakeJmapServer;
  ids: { a: string; b: string };
}

const SESSION = {
  user: { id: "u1", login: "ui-test-admin", role: "admin" },
  device: { id: "d1", label: "Edge on Windows", userAgentFamily: "Edge" },
  session: { id: "s1", createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2027-12-08T00:00:00.000Z", recentAuth: true },
  totpEnabled: false,
};

export async function installGateway(page: Page, opts: { inboxCount?: number } = {}): Promise<Gateway> {
  const { server, a, b } = seedFake({ inboxCount: opts.inboxCount ?? 60 });
  await page.route("**/api/v1/**", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\/v1/, "");
    if (path === "/health") return route.fulfill({ json: { status: "ok" } });
    if (path === "/auth/session") return route.fulfill({ json: SESSION });
    if (path === "/auth/logout") return route.fulfill({ status: 204 });
    if (path === "/jmap/events") return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "no events" } } });
    try {
      const data = req.postDataBuffer();
      const body = path.startsWith("/jmap/upload") ? (data ? new Uint8Array(data) : undefined) : (req.postData() ?? undefined);
      const r = await server.handleHttp(req.method(), path, req.headers(), body);
      await route.fulfill({
        status: r.status,
        headers: r.headers,
        body: typeof r.body === "string" ? r.body : Buffer.from(r.body),
      });
    } catch {
      await route.abort("connectionrefused"); // the fake is "offline"
    }
  });
  return { server, ids: { a: a.id, b: b.id } };
}
