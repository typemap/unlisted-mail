import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HealthStatus } from "./HealthStatus";

function renderStatus() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <HealthStatus />
    </QueryClientProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("HealthStatus", () => {
  it("shows reachable when the API answers ok", async () => {
    const f = vi.fn(async () => Response.json({ status: "ok" }));
    vi.stubGlobal("fetch", f);
    renderStatus();
    expect(await screen.findByText("API reachable")).toBeInTheDocument();
    expect(f).toHaveBeenCalledWith("/api/v1/health", expect.anything());
  });

  it("shows degraded when the API answers 503", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ status: "down" }, { status: 503 }));
    renderStatus();
    expect(await screen.findByText(/dependency is down/)).toBeInTheDocument();
  });

  it("shows unreachable when fetch fails", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("network");
    });
    renderStatus();
    expect(await screen.findByText("API unreachable")).toBeInTheDocument();
  });
});
