import { screen, waitFor, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthGate } from "./AuthGate";
import { err, renderWithClient, sessionFixture, stubApi } from "../test/api";
import type { Handler } from "../test/api";
import { sessionKey } from "../api/auth";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A tiny fake server: tracks whether the browser holds a session. */
function server(opts: { totp?: boolean; onLogin?: Handler } = {}) {
  let loggedIn = false;
  const handler: Handler = (c) => {
    if (c.path === "/auth/session") return loggedIn ? Response.json(sessionFixture()) : err(401, "unauthenticated");
    if (c.path === "/auth/login") {
      const r = opts.onLogin?.(c);
      if (r) return r;
      const b = c.body as { login: string; password: string; totp?: string; recoveryCode?: string };
      if (b.password !== "correct horse") return err(401, "invalid_credentials");
      if (opts.totp && !b.totp && !b.recoveryCode) return err(401, "second_factor_required");
      if (opts.totp && b.totp && b.totp !== "123456") return err(401, "invalid_credentials");
      loggedIn = true;
      return Response.json({ user: { id: "u1", login: b.login, role: "admin" } });
    }
    if (c.path === "/auth/logout") {
      loggedIn = false;
      return new Response(null, { status: 204 });
    }
    return undefined;
  };
  return handler;
}

async function fillCredentials(user: ReturnType<typeof userEvent.setup>, password = "correct horse") {
  await user.type(screen.getByLabelText("Login"), "admin@example.test");
  await user.type(screen.getByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: "Continue" }));
}

describe("auth gate", () => {
  it("shows the login screen when unauthenticated, linking to sign-up and recovery only", async () => {
    stubApi(server());
    renderWithClient(<AuthGate />);
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getAllByRole("link").map((l) => l.getAttribute("href"))).toEqual(["#/register", "#/recover"]);
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    const login = screen.getByLabelText("Login");
    expect(login).toHaveAttribute("autocomplete", "username");
    expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "current-password");
  });

  it("shows the shell when a session exists", async () => {
    stubApi(() => Response.json(sessionFixture()));
    renderWithClient(<AuthGate />);
    expect(await screen.findByRole("navigation", { name: "Mailboxes and folders" })).toBeInTheDocument();
    expect(screen.getAllByText("admin@example.test").length).toBeGreaterThan(0);
  });

  it("offers a retry when the server cannot be reached", async () => {
    const calls = stubApi(() => err(503, "service_unavailable"));
    renderWithClient(<AuthGate />);
    expect(await screen.findByText("The server had a problem")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(calls.filter((c) => c.path === "/auth/session").length).toBe(2));
  });

  it("logs in with password, sending the CSRF header and same-origin credentials", async () => {
    const calls = stubApi(server());
    const user = userEvent.setup();
    renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    await fillCredentials(user);
    expect(await screen.findByRole("navigation", { name: "Mailboxes and folders" })).toBeInTheDocument();
    const login = calls.find((c) => c.path === "/auth/login")!;
    expect(login.method).toBe("POST");
    expect(login.headers["X-Requested-With"]).toBe("private-mail");
    expect(login.credentials).toBe("same-origin");
    expect(login.body).toEqual({ login: "admin@example.test", password: "correct horse" });
    const get = calls.find((c) => c.path === "/auth/session")!;
    expect(get.headers["X-Requested-With"]).toBeUndefined();
  });

  it("shows one uniform message for invalid credentials and keeps the login", async () => {
    stubApi(server());
    const user = userEvent.setup();
    renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    await fillCredentials(user, "wrong");
    expect(await screen.findByRole("alert")).toHaveTextContent("Login or password is incorrect.");
    expect(screen.getByLabelText("Login")).toHaveValue("admin@example.test");
    expect(screen.getByLabelText("Password")).toHaveValue("");
  });

  it("does not submit twice while a login is in flight", async () => {
    let release: (r: Response) => void = () => {};
    const pending = new Promise<Response>((r) => (release = r));
    const calls = stubApi((c) => (c.path === "/auth/login" ? (pending as never) : server()(c)));
    const user = userEvent.setup();
    renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    await user.type(screen.getByLabelText("Login"), "a@b.test");
    await user.type(screen.getByLabelText("Password"), "correct horse{Enter}");
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Signing in…" }));
    expect(calls.filter((c) => c.path === "/auth/login")).toHaveLength(1);
    await act(async () => release(err(401, "invalid_credentials")));
  });

  it("asks for the second factor, accepts a pasted code and signs in", async () => {
    const calls = stubApi(server({ totp: true }));
    const user = userEvent.setup();
    renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    await fillCredentials(user);
    const code = await screen.findByLabelText("6-digit code");
    expect(code).toHaveAttribute("autocomplete", "one-time-code");
    await waitFor(() => expect(code).toHaveFocus());
    await user.click(code);
    await user.paste("123 456");
    expect(await screen.findByRole("navigation", { name: "Mailboxes and folders" })).toBeInTheDocument();
    const last = calls.filter((c) => c.path === "/auth/login").at(-1)!;
    expect(last.body).toEqual({ login: "admin@example.test", password: "correct horse", totp: "123456" });
  });

  it("reports a wrong code and lets the user switch to a recovery code", async () => {
    const calls = stubApi(server({ totp: true }));
    const user = userEvent.setup();
    renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    await fillCredentials(user);
    await user.type(await screen.findByLabelText("6-digit code"), "000000");
    expect(await screen.findByRole("alert")).toHaveTextContent("That code didn't work");
    await user.click(screen.getByRole("button", { name: "Use a recovery code instead" }));
    await user.type(await screen.findByLabelText("Recovery code"), "ABCD-EFGH{Enter}");
    expect(await screen.findByRole("navigation", { name: "Mailboxes and folders" })).toBeInTheDocument();
    const last = calls.filter((c) => c.path === "/auth/login").at(-1)!;
    expect(last.body).toEqual({
      login: "admin@example.test",
      password: "correct horse",
      recoveryCode: "ABCD-EFGH",
    });
  });

  it("counts down a rate limit from Retry-After and re-enables the form", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], shouldAdvanceTime: false });
    let limited = true;
    stubApi(
      server({ onLogin: () => (limited ? err(429, "rate_limited", { "Retry-After": "30" }) : undefined) }),
    );
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    await fillCredentials(user);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Try again in 30 seconds.");
    expect(alert).toHaveTextContent("0:30");
    const btn = screen.getByRole("button", { name: /Try again in 0:30/ });
    expect(btn).toBeDisabled();
    await act(async () => void vi.advanceTimersByTime(10_000));
    expect(screen.getByRole("button", { name: /Try again in 0:20/ })).toBeDisabled();
    limited = false;
    await act(async () => void vi.advanceTimersByTime(20_500));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });

  it("shows a generic retry message when login fails with 503", async () => {
    const calls = stubApi(server({ onLogin: () => err(503, "service_unavailable") }));
    const user = userEvent.setup();
    renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    await fillCredentials(user);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The server had a problem. Try again in a moment.");
    expect(alert).not.toHaveTextContent("incorrect");
    expect(calls.filter((c) => c.path === "/auth/login")).toHaveLength(1);
  });

  it("clears the query cache on logout and returns to the login screen", async () => {
    stubApi(server());
    const user = userEvent.setup();
    const { client } = renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    await fillCredentials(user);
    await screen.findByRole("navigation", { name: "Mailboxes and folders" });
    client.setQueryData(["sessions"], { sessions: [{ id: "x" }] });
    expect(client.getQueryData(["sessions"])).toBeDefined();

    await user.click(screen.getAllByRole("button", { name: /admin@example.test/ })[0]!);
    await user.click(await screen.findByRole("menuitem", { name: "Log out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(client.getQueryData(["sessions"])).toBeUndefined();
    expect(client.getQueryData(sessionKey)).toBeNull();
    expect(within(document.body).queryByRole("navigation")).not.toBeInTheDocument();
  });
});
