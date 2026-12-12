import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog";
import { err, renderWithClient, sessionFixture, stubApi } from "../test/api";
import type { Handler } from "../test/api";
import type { SessionInfo } from "../api/auth";

afterEach(() => vi.unstubAllGlobals());

function open(session: SessionInfo = sessionFixture()) {
  return renderWithClient(<SettingsDialog open session={session} onClose={() => {}} />);
}

describe("settings frame", () => {
  it("lists every settings section and marks unbuilt ones as not available", async () => {
    stubApi(() => undefined);
    open();
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(nav).getAllByRole("button")).toHaveLength(14);
    expect(within(nav).getAllByText("Not available yet")).toHaveLength(12);
    await userEvent.click(within(nav).getByRole("button", { name: /Filters/ }));
    expect(screen.getByText(/settings have not been built/)).toBeInTheDocument();
  });
});

describe("two-factor enrolment", () => {
  const setupHandler: Handler = (c) => {
    if (c.path === "/auth/totp/setup")
      return Response.json({
        otpauthUri: "otpauth://totp/Mail:admin?secret=JBSWY3DPEHPK3PXP&issuer=Mail",
        secret: "JBSWY3DPEHPK3PXP",
      });
    if (c.path === "/auth/totp/confirm") {
      return (c.body as { code: string }).code === "123456"
        ? Response.json({ totpEnabled: true })
        : err(400, "invalid_code");
    }
    return undefined;
  };

  it("shows a QR code and the secret, rejects a bad code and confirms a good one", async () => {
    const calls = stubApi(setupHandler);
    const user = userEvent.setup();
    open();
    await user.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    expect(await screen.findByRole("img", { name: /QR code/ })).toBeInTheDocument();
    expect(screen.getByTestId("totp-secret")).toHaveTextContent("JBSW Y3DP EHPK 3PXP");
    const input = screen.getByLabelText("Code from your app");
    await user.type(input, "000000");
    await user.click(screen.getByRole("button", { name: "Turn on" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("isn't valid");
    await user.type(screen.getByLabelText("Code from your app"), "123456");
    await user.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(screen.queryByTestId("totp-secret")).not.toBeInTheDocument());
    expect(calls.find((c) => c.path === "/auth/totp/setup")!.headers["X-Requested-With"]).toBe("private-mail");
  });

  it("offers a log-in-again path when the API answers reauth_required", async () => {
    stubApi((c) => (c.path === "/auth/totp/setup" ? err(403, "reauth_required") : undefined));
    const user = userEvent.setup();
    open();
    await user.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    expect(await screen.findByText(/needs a recent login/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Log in again" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Set up authenticator app" })).toBeDisabled();
  });

  it("asks to log in again up front when the session is no longer recent", () => {
    stubApi(() => undefined);
    const s = sessionFixture();
    open({ ...s, session: { ...s.session, recentAuth: false } });
    expect(screen.getByText(/needs a recent login/)).toBeInTheDocument();
  });
});

describe("recovery codes", () => {
  it("shows the codes once, with a warning, and drops them after Done", async () => {
    const codes = ["AAAA-1111", "BBBB-2222", "CCCC-3333"];
    const calls = stubApi((c) =>
      c.path === "/auth/recovery-codes" ? Response.json({ recoveryCodes: codes }) : undefined,
    );
    const user = userEvent.setup();
    const { client } = open(sessionFixture({ totpEnabled: true }));
    await user.click(screen.getByRole("button", { name: "Generate new codes" }));
    expect(screen.getByText("This replaces your current codes.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Generate" }));
    const list = await screen.findByRole("list", { name: "Recovery codes" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(codes);
    expect(screen.getByRole("alert")).toHaveTextContent("They will not be shown again");
    expect(screen.getByRole("button", { name: /Download/ })).toBeInTheDocument();
    expect(JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data))).not.toContain("AAAA-1111");
    expect(JSON.stringify(client.getMutationCache().getAll().map((m) => m.state.data))).not.toContain("AAAA");

    const done = screen.getByRole("button", { name: "Done" });
    expect(done).toBeDisabled();
    await user.click(screen.getByLabelText("I have saved these codes"));
    await user.click(done);
    expect(screen.queryByText("AAAA-1111")).not.toBeInTheDocument();
    expect(calls.filter((c) => c.path === "/auth/recovery-codes")).toHaveLength(1);
  });

  it("cannot generate before two-factor is on", () => {
    stubApi(() => undefined);
    open();
    expect(screen.queryByRole("button", { name: "Generate new codes" })).not.toBeInTheDocument();
    expect(screen.getByText("Turn on two-factor authentication first.")).toBeInTheDocument();
  });
});

describe("sessions and devices", () => {
  const sessions = [
    { id: "s1", deviceId: "d1", deviceLabel: "Edge on Windows", current: true },
    { id: "s2", deviceId: "d2", deviceLabel: "Firefox on Linux", current: false },
  ].map((s) => ({
    ...s,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-01-01T01:00:00.000Z",
    expiresAt: "2026-01-08T00:00:00.000Z",
  }));
  const devices = [
    { id: "d1", label: "Edge on Windows", userAgentFamily: "Edge", lastSeenDay: "2026-01-01", activeSessions: 1, current: true },
    { id: "d2", label: "Firefox on Linux", userAgentFamily: "Firefox", lastSeenDay: "2026-01-01", activeSessions: 1, current: false },
  ].map((d) => ({ ...d, createdAt: "2026-01-01T00:00:00.000Z" }));

  it("lists sessions with the current one marked, and revokes another after confirmation", async () => {
    let list = sessions;
    const calls = stubApi((c) => {
      if (c.path === "/sessions" && c.method === "GET") return Response.json({ sessions: list });
      if (c.path === "/devices") return Response.json({ devices });
      if (c.path === "/sessions/s2" && c.method === "DELETE") {
        list = sessions.filter((s) => s.id !== "s2");
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    const user = userEvent.setup();
    open();
    await user.click(screen.getByRole("button", { name: "Devices and sessions" }));
    expect(await screen.findByText("This session")).toBeInTheDocument();
    expect(screen.getAllByText("This device")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Revoke session on Edge/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Revoke session on Firefox on Linux" }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false); // nothing until confirmed
    await user.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.path === "/sessions/s2")).toBe(true));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Revoke session on Firefox/ })).not.toBeInTheDocument());
    expect(calls.find((c) => c.method === "DELETE")!.headers["X-Requested-With"]).toBe("private-mail");
  });

  it("revokes all other sessions in one confirmed action", async () => {
    const calls = stubApi((c) => {
      if (c.path === "/sessions" && c.method === "GET") return Response.json({ sessions });
      if (c.path === "/devices") return Response.json({ devices });
      if (c.method === "DELETE") return new Response(null, { status: 204 });
      return undefined;
    });
    const user = userEvent.setup();
    open();
    await user.click(screen.getByRole("button", { name: "Devices and sessions" }));
    await user.click(await screen.findByRole("button", { name: "Log out other sessions" }));
    await user.click(screen.getByRole("button", { name: "Log out others" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/sessions/s2"]));
  });
});
