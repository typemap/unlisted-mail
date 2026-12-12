import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { webcrypto } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthGate } from "./AuthGate";
import { renderWithClient, stubApi } from "../test/api";
import { createFakeAuth } from "../test/fakeAuth";
import type { FakeAuthOptions } from "../test/fakeAuth";

beforeAll(() => {
  // jsdom has no crypto.subtle; the solver falls back to the main thread (no Worker in jsdom) and needs it.
  if (!globalThis.crypto?.subtle) vi.stubGlobal("crypto", webcrypto);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const PASSWORD = "correct horse battery";

async function fillForm(user: ReturnType<typeof userEvent.setup>, username = "alice") {
  await user.type(await screen.findByLabelText("Username"), username);
  await user.type(screen.getByLabelText("Password"), PASSWORD);
  await user.type(screen.getByLabelText("Confirm password"), PASSWORD);
}

function setup(opts: FakeAuthOptions = {}) {
  const fake = createFakeAuth(opts);
  const calls = stubApi(fake.handler);
  window.location.hash = "#/register";
  vi.stubGlobal("crypto", globalThis.crypto?.subtle ? globalThis.crypto : webcrypto);
  return { fake, calls, user: userEvent.setup() };
}

describe("registration", () => {
  it("links to it from the login screen", async () => {
    stubApi(createFakeAuth().handler);
    window.location.hash = "";
    renderWithClient(<AuthGate />);
    await screen.findByRole("heading", { name: "Sign in" });
    expect(screen.getByRole("link", { name: "Create one" })).toHaveAttribute("href", "#/register");
    expect(screen.getByRole("link", { name: /Recover with your phrase/ })).toHaveAttribute("href", "#/recover");
  });

  it("shows a closed state when registration is off", async () => {
    setup({ open: false });
    renderWithClient(<AuthGate />);
    expect(await screen.findByRole("heading", { name: "Sign-up is closed" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();
  });

  it("checks availability after a pause and reports taken / reserved / available", async () => {
    const { calls, user } = setup({ taken: ["bob"], reserved: ["admin"] });
    renderWithClient(<AuthGate />);
    const field = await screen.findByLabelText("Username");
    expect(field.closest("div")).toHaveTextContent("@unlistd.xyz");

    await user.type(field, "bob");
    expect(calls.filter((c) => c.path.startsWith("/auth/register/username"))).toHaveLength(0); // debounced
    expect(await screen.findByText("That username is taken.", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(field).toHaveAttribute("aria-invalid", "true");

    await user.clear(field);
    await user.type(field, "admin");
    expect(await screen.findByText(/reserved/, {}, { timeout: 2000 })).toBeInTheDocument();

    await user.clear(field);
    await user.type(field, "ALICE");
    expect(await screen.findByText("Available", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(field).toHaveValue("alice");
    const queried = calls.filter((c) => c.path.startsWith("/auth/register/username")).map((c) => c.path);
    expect(queried).not.toContain("/auth/register/username?u=a"); // one request per pause, not per key
  });

  it("explains a too-short username locally without calling the server", async () => {
    const { calls, user } = setup();
    renderWithClient(<AuthGate />);
    await user.type(await screen.findByLabelText("Username"), "ab");
    expect(await screen.findByText("Use at least 3 characters.", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(calls.some((c) => c.path.startsWith("/auth/register/username"))).toBe(false);
  });

  it("keeps submit disabled until the form is valid, and flags a mismatch", async () => {
    const { user } = setup();
    renderWithClient(<AuthGate />);
    await user.type(await screen.findByLabelText("Username"), "alice");
    await user.type(screen.getByLabelText("Password"), PASSWORD);
    await user.type(screen.getByLabelText("Confirm password"), "different");
    expect(screen.getByText("The passwords don't match.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create account" })).toBeDisabled();
  });

  it("registers, shows the phrase, demands two words, then enters the mailbox", async () => {
    const { fake, calls, user } = setup();
    renderWithClient(<AuthGate />);
    await fillForm(user);
    await screen.findByText("Available", {}, { timeout: 2000 });
    await user.click(screen.getByLabelText(/I accept the/));
    const submit = screen.getByRole("button", { name: "Create account" });
    expect(submit).toBeEnabled();
    await user.click(submit);

    expect(await screen.findByRole("heading", { name: "Save your recovery phrase" }, { timeout: 5000 })).toBeInTheDocument();
    const reg = calls.find((c) => c.path === "/auth/register")!;
    expect(reg.headers["X-Requested-With"]).toBe("private-mail");
    expect(reg.body).toMatchObject({ username: "alice", password: PASSWORD, acceptTerms: true });
    expect(fake.challengesIssued()).toBe(1); // solved in the background, one challenge used

    const phrase = fake.accounts.get("alice@unlistd.xyz")!.phrase;
    const list = screen.getByRole("list", { name: /Recovery phrase/ });
    expect(within(list).getAllByRole("listitem")).toHaveLength(12);
    expect(screen.getByRole("button", { name: "Continue to my mailbox" })).toBeDisabled();

    await user.click(screen.getByLabelText(/I saved my recovery phrase/));
    const labels = ["Word", "Word"].map((_, n) => screen.getAllByLabelText(/^Word \d+$/)[n]!);
    // A wrong word keeps Continue locked.
    await user.type(labels[0]!, "nope");
    expect(screen.getByRole("button", { name: "Continue to my mailbox" })).toBeDisabled();
    await user.clear(labels[0]!);
    for (const input of labels) {
      const n = Number(/^Word (\d+)$/.exec(input.getAttribute("id") ? document.querySelector(`label[for="${input.id}"]`)!.textContent! : "")![1]);
      await user.type(input, phrase[n - 1]!.toUpperCase()); // case-insensitive
    }
    const go = screen.getByRole("button", { name: "Continue to my mailbox" });
    expect(go).toBeEnabled();
    await user.click(go);
    expect(await screen.findByRole("navigation", { name: "Mailboxes and folders" })).toBeInTheDocument();
  });

  it("offers every domain, defaults to the first and re-checks availability when it changes", async () => {
    const { fake, calls, user } = setup();
    fake.accounts.set("carol@feds.ceo", { password: "x", phrase: [] });
    renderWithClient(<AuthGate />);
    const picker = await screen.findByRole("combobox", { name: "Domain" });
    expect(within(picker).getAllByRole("option")).toHaveLength(9);
    expect(picker).toHaveValue("unlistd.xyz");

    await user.type(screen.getByLabelText("Username"), "carol");
    expect(await screen.findByText("Available", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(calls.some((c) => c.path === "/auth/register/username?u=carol&d=unlistd.xyz")).toBe(true);

    await user.selectOptions(picker, "feds.ceo");
    expect(await screen.findByText("That username is taken.", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(calls.some((c) => c.path === "/auth/register/username?u=carol&d=feds.ceo")).toBe(true);

    await user.selectOptions(picker, "popstar.bio");
    expect(await screen.findByText("Available", {}, { timeout: 2000 })).toBeInTheDocument();
  });

  it("sends the chosen domain on register and shows the full address on the phrase screen", async () => {
    const { fake, calls, user } = setup();
    renderWithClient(<AuthGate />);
    await user.selectOptions(await screen.findByRole("combobox", { name: "Domain" }), "doxer.vip");
    await fillForm(user);
    await screen.findByText("Available", {}, { timeout: 2000 });
    await user.click(screen.getByLabelText(/I accept the/));
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("heading", { name: "Save your recovery phrase" }, { timeout: 5000 })).toBeInTheDocument();
    expect(calls.find((c) => c.path === "/auth/register")!.body).toMatchObject({ username: "alice", domain: "doxer.vip" });
    expect(fake.accounts.has("alice@doxer.vip")).toBe(true);
    expect(screen.getAllByText(/alice@doxer\.vip/).length).toBeGreaterThan(0);
  });

  it("shows a fixed suffix, no picker, for a server that sends only `domain`", async () => {
    const { calls, user } = setup({ legacyConfig: true, domains: ["unlistd.xyz"] });
    renderWithClient(<AuthGate />);
    const field = await screen.findByLabelText("Username");
    expect(screen.queryByRole("combobox", { name: "Domain" })).not.toBeInTheDocument();
    expect(field.closest("div")).toHaveTextContent("@unlistd.xyz");
    await user.type(field, "alice");
    await screen.findByText("Available", {}, { timeout: 2000 });
    expect(calls.some((c) => c.path === "/auth/register/username?u=alice&d=unlistd.xyz")).toBe(true);
  });

  it("handles invalid_domain on register: error shown, nothing created", async () => {
    const { fake, user } = setup();
    renderWithClient(<AuthGate />);
    await user.selectOptions(await screen.findByRole("combobox", { name: "Domain" }), "doxer.vip");
    await fillForm(user);
    await screen.findByText("Available", {}, { timeout: 2000 });
    await user.click(screen.getByLabelText(/I accept the/));
    // The list shrinks server-side between the form load and the submit.
    fake.domains.splice(1);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText(/domain isn't available/, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Save your recovery phrase" })).not.toBeInTheDocument();
  });

  it("re-fetches the challenge and retries once on pow_expired", async () => {
    const { fake, calls, user } = setup({ failPowTimes: 1 });
    renderWithClient(<AuthGate />);
    await fillForm(user);
    await screen.findByText("Available", {}, { timeout: 2000 });
    await user.click(screen.getByLabelText(/I accept the/));
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("heading", { name: "Save your recovery phrase" }, { timeout: 8000 })).toBeInTheDocument();
    expect(calls.filter((c) => c.path === "/auth/register")).toHaveLength(2);
    expect(fake.challengesIssued()).toBe(2);
  });

  it("counts down a rate limit", async () => {
    const { user } = setup({ rateLimitSeconds: 30 });
    renderWithClient(<AuthGate />);
    await fillForm(user);
    await screen.findByText("Available", {}, { timeout: 2000 });
    await user.click(screen.getByLabelText(/I accept the/));
    await user.click(screen.getByRole("button", { name: "Create account" }));
    const btn = await screen.findByRole("button", { name: /Try again in 0:30/ }, { timeout: 5000 });
    expect(btn).toBeDisabled();
  });
});

describe("recovery", () => {
  it("resets the password with a pasted numbered phrase and shows a new phrase", async () => {
    const fake = createFakeAuth();
    const calls = stubApi(fake.handler);
    vi.stubGlobal("crypto", globalThis.crypto?.subtle ? globalThis.crypto : webcrypto);
    fake.accounts.set("carol@unlistd.xyz", {
      password: "old password 123",
      phrase: ["amber", "bridge", "candle", "delta", "ember", "forest", "garden", "harbor", "island", "jungle", "kernel", "lantern"],
    });
    window.location.hash = "#/recover";
    const user = userEvent.setup();
    renderWithClient(<AuthGate />);
    await user.type(await screen.findByLabelText("Address"), "Carol@unlistd.xyz");
    await user.click(screen.getByLabelText("Recovery phrase"));
    await user.paste("1. amber 2. bridge 3. candle 4. delta\n5. ember 6. forest 7. garden 8. harbor\n9. island 10. jungle 11. kernel 12. lantern");
    expect(screen.getByText(/12 of 12 words/)).toBeInTheDocument();
    await user.type(screen.getByLabelText("New password"), "brand new password");
    await user.type(screen.getByLabelText("Confirm password"), "brand new password");
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    expect(await screen.findByRole("heading", { name: "Password reset" })).toBeInTheDocument();
    const body = calls.find((c) => c.path === "/auth/recover")!.body as { login: string; recoveryPhrase: string };
    expect(body.login).toBe("carol@unlistd.xyz");
    expect(body.recoveryPhrase.split(" ")).toHaveLength(12); // one space-separated string (API contract)
    expect(fake.accounts.get("carol@unlistd.xyz")!.password).toBe("brand new password");
  });

  it("shows one generic message for a wrong phrase", async () => {
    stubApi(createFakeAuth().handler);
    window.location.hash = "#/recover";
    const user = userEvent.setup();
    renderWithClient(<AuthGate />);
    await user.type(await screen.findByLabelText("Address"), "nobody@unlistd.xyz");
    await user.click(screen.getByLabelText("Recovery phrase"));
    await user.paste("a b c d e f g h i j k l");
    await user.type(screen.getByLabelText("New password"), "brand new password");
    await user.type(screen.getByLabelText("Confirm password"), "brand new password");
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The address or the recovery phrase is incorrect.");
    await waitFor(() => expect(screen.getByRole("button", { name: "Reset password" })).toBeEnabled());
  });
});

describe("terms", () => {
  it("renders the terms with no network call", async () => {
    const calls = stubApi(createFakeAuth().handler);
    window.location.hash = "#/terms";
    renderWithClient(<AuthGate />);
    expect(await screen.findByRole("heading", { name: "Terms of use" })).toBeInTheDocument();
    expect(screen.getByText(/recovery phrase is the only way/i)).toBeInTheDocument();
    expect(calls.filter((c) => c.path.startsWith("/auth/register"))).toHaveLength(0);
  });
});
