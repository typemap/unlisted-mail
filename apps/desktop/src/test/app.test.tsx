import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import { setBackend } from "../ipc/client";
import { setup } from "./helpers";

afterEach(() => setBackend(null));

const row = (text: string | RegExp) => screen.findByRole("option", { name: text });
const frame = () => screen.getByTitle(/Message body/) as HTMLIFrameElement;

describe("list, select, read", () => {
  it("lists the unified inbox, opens a message and marks it read", async () => {
    const { user } = setup();
    const r = await row(/Q3 roadmap review: notes/);
    expect(r).toHaveAttribute("data-unread", "true");
    await user.click(r);
    expect(await screen.findByRole("heading", { level: 1, name: /Q3 roadmap review/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("option", { name: /Q3 roadmap review/ })).toHaveAttribute("data-unread", "false"));
  });

  it("renders mail HTML only in a sandboxed iframe (no scripts, no same-origin) with a CSP that blocks remote images", async () => {
    const { user } = setup();
    await user.click(await row(/The December issue/));
    await screen.findByRole("button", { name: /Load remote images \(3\)/ });
    const f = frame();
    expect(f.getAttribute("sandbox")).toBe("allow-popups allow-popups-to-escape-sandbox");
    expect(f.getAttribute("sandbox")).not.toMatch(/allow-scripts|allow-same-origin/);
    expect(f.srcdoc).toContain("default-src 'none'");
    expect(f.srcdoc).not.toMatch(/img-src[^;]*https:/);
  });

  it("loads remote images on request for that message only, and remembers it", async () => {
    const { user } = setup();
    await user.click(await row(/The December issue/));
    await user.click(await screen.findByRole("button", { name: /Load remote images \(3\)/ }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Load remote images/ })).not.toBeInTheDocument());
    expect(frame().srcdoc).toMatch(/img-src[^;]*https:/);
    // another message, then back: the engine reports remoteContentAllowed, so no bar and images stay allowed
    await user.click(await row(/Brand refresh: round 2 files/));
    await screen.findByRole("heading", { level: 1, name: /Brand refresh/ });
    await user.click(screen.getByRole("option", { name: /The December issue/ }));
    await screen.findByTitle(/Message body: The December/);
    expect(screen.queryByRole("button", { name: /Load remote images/ })).not.toBeInTheDocument();
    expect(frame().srcdoc).toMatch(/img-src[^;]*https:/);
  });

  it("shows the conversation from list_thread", async () => {
    const { user } = setup();
    await user.click(await row(/Brand refresh: round 2 files/));
    expect(await screen.findByText(/Conversation · 3/)).toBeInTheDocument();
  });

  it("drops a selection whose message disappeared (ids can change after a UIDVALIDITY reset)", async () => {
    const { user, backend } = setup();
    const r = await row(/Q3 roadmap review: notes/);
    await user.click(r);
    await user.keyboard("x");
    expect(await screen.findByText("1 selected")).toBeInTheDocument();
    const page = await backend.search({ query: "Q3 roadmap review", limit: 5 });
    const id = page.items.find((i) => i.subject.startsWith("Q3 roadmap review: notes"))?.id ?? "";
    await backend.deleteMessages({ ids: [id] });
    await waitFor(() => expect(screen.queryByText("1 selected")).not.toBeInTheDocument());
  });

  it("shows attachments with open and save actions", async () => {
    const { user } = setup();
    await user.click(await row(/Brand refresh: round 2 files/));
    expect(await screen.findByText("harbor-brand-round2.pdf")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save harbor-brand-round2.pdf" }));
    expect(await screen.findByText("Saved harbor-brand-round2.pdf")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open harbor-brand-round2.pdf" }));
  });

  it("moves with j and k", async () => {
    const { user } = setup();
    await row(/Q3 roadmap review: notes/);
    await user.keyboard("j");
    expect(await screen.findByRole("heading", { level: 1, name: /Q3 roadmap review/ })).toBeInTheDocument();
    await user.keyboard("j");
    expect(await screen.findByRole("heading", { level: 1, name: /Brand refresh/ })).toBeInTheDocument();
    await user.keyboard("k");
    expect(await screen.findByRole("heading", { level: 1, name: /Q3 roadmap review/ })).toBeInTheDocument();
  });

  it("shows an empty state for a folder with no messages", async () => {
    const { user } = setup();
    await row(/Q3 roadmap/);
    // Drafts exist, Junk (Spam) of the unlisted account does not.
    const accounts = screen.getByRole("region", { name: "alex@unlistd.xyz" });
    await user.click(within(accounts).getByRole("button", { name: /Spam/ }));
    expect(await screen.findByText("This folder is empty")).toBeInTheDocument();
  });
});

describe("flags and undo", () => {
  it("stars with s and updates the row", async () => {
    const { user } = setup();
    await user.click(await row(/Q3 roadmap review: notes/));
    await screen.findByRole("heading", { level: 1, name: /Q3 roadmap/ });
    await user.keyboard("s");
    await waitFor(() => {
      const r = screen.getByRole("option", { name: /Q3 roadmap review/ });
      expect(within(r).getByRole("button", { name: "Remove star" })).toBeInTheDocument();
    });
  });

  it("marks unread with u", async () => {
    const { user } = setup();
    await user.click(await row(/Q3 roadmap review: notes/));
    await screen.findByRole("heading", { level: 1, name: /Q3 roadmap/ });
    await user.keyboard("u");
    await waitFor(() => expect(screen.getByRole("option", { name: /Q3 roadmap review/ })).toHaveAttribute("data-unread", "true"));
  });

  it("archives with e, offers undo, and undo restores the message", async () => {
    const { user } = setup();
    await user.click(await row(/Q3 roadmap review: notes/));
    await screen.findByRole("heading", { level: 1, name: /Q3 roadmap/ });
    await user.keyboard("e");
    expect(await screen.findByText("Archived 1 message")).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Q3 roadmap review/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await row(/Q3 roadmap review: notes/)).toBeInTheDocument();
  });

  it("deletes with # to Trash with undo", async () => {
    const { user } = setup();
    await user.click(await row(/Lena Vogt/));
    await screen.findByRole("heading", { level: 1, name: /Venue for the offsite/ });
    await user.keyboard("#");
    expect(await screen.findByText("Moved 1 message to Trash")).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Lena Vogt/ })).not.toBeInTheDocument();
  });

  it("bulk-archives a multi-selection made with x and Ctrl+click", async () => {
    const { user } = setup();
    await user.click(await row(/Q3 roadmap review: notes/));
    await user.keyboard("x");
    await user.keyboard("{Control>}");
    await user.click(screen.getByRole("option", { name: /Mum/ }));
    await user.keyboard("{/Control}");
    expect(await screen.findByText("2 selected")).toBeInTheDocument();
    await user.click(within(screen.getByRole("toolbar", { name: "Selected messages" })).getByRole("button", { name: "Archive" }));
    expect(await screen.findByText("Archived 2 messages")).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Mum/ })).not.toBeInTheDocument();
  });
});

describe("add account", () => {
  it("walks discover, test, add and first sync", async () => {
    const { user } = setup({ empty: true });
    const email = await screen.findByLabelText("Email address");
    await user.type(email, "someone@gmail.com");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    // Gmail offers Google sign-in first; the app-password form is the advanced fallback.
    const usePw = await screen.findByRole("button", { name: "Use a password instead" });
    expect(screen.queryByText(/Gmail needs an app password/)).not.toBeInTheDocument();
    await user.click(usePw);
    expect(await screen.findByText(/Gmail needs an app password/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /How to create a Google app password/ })).toBeInTheDocument();

    // advanced settings are editable
    await user.click(screen.getByRole("button", { name: /Advanced/ }));
    expect(screen.getByLabelText("IMAP server")).toHaveValue("imap.gmail.com");

    // wrong password is reported, and does not add an account
    await user.type(screen.getByLabelText("App password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Sign-in was rejected/);

    await user.clear(screen.getByLabelText("App password"));
    await user.type(screen.getByLabelText("App password"), "abcd efgh ijkl mnop");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(/Connected to/)).toBeInTheDocument();
    await user.click(within(screen.getByRole("region", { name: "Add account" })).getByRole("button", { name: "Add account" }));

    expect(await screen.findByRole("heading", { name: "You are all set" }, { timeout: 4000 })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open inbox" }));
    expect(await row(/Welcome to your new mailbox/)).toBeInTheDocument();
    // the password field is gone and nothing in the DOM holds it
    expect(document.body.innerHTML).not.toContain("abcd efgh");
  });

  it("rejects a malformed address before calling the engine", async () => {
    const { user } = setup({ empty: true });
    await user.type(await screen.findByLabelText("Email address"), "not-an-email");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/full email address/);
  });
});

const PW = "correct horse battery staple";
const region = () => screen.getByRole("region", { name: "Add account" });

async function toSignIn(user: ReturnType<typeof setup>["user"], address: string) {
  await user.type(await screen.findByLabelText("Email address"), address);
  await user.click(screen.getByRole("button", { name: "Continue" }));
  return screen.findByLabelText("Your unlisted password");
}

describe("unlisted sign-in", () => {
  it("shows the unlisted step instead of IMAP settings, signs in and syncs", async () => {
    const { user } = setup({ empty: true });
    const pw = await toSignIn(user, "me@unlistd.xyz");
    expect(within(region()).getByRole("heading", { name: "Sign in to unlisted" })).toBeInTheDocument();
    expect(within(region()).getByText("me@unlistd.xyz")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Advanced/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("IMAP server")).not.toBeInTheDocument();
    expect(screen.queryByText(/IMAP not available/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Create one at unlistd.xyz\/register/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
    await user.type(pw, PW);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "You are all set" }, { timeout: 4000 })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open inbox" }));
    expect(await row(/Welcome to your new mailbox/)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(PW);
  });

  it("reports a wrong password and does not add the account", async () => {
    const { user, backend } = setup({ empty: true });
    await user.type(await toSignIn(user, "me@unlistd.xyz"), "nope");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Sign-in was rejected/);
    expect(await backend.listAccounts()).toHaveLength(0);
  });

  it("asks for the 6-digit code after the password, rejects a wrong code and accepts the right one", async () => {
    const { user } = setup({ empty: true });
    await user.type(await toSignIn(user, "me.2fa@unlistd.xyz"), PW);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Two-step verification" })).toBeInTheDocument();
    const code = screen.getByLabelText("Verification code");
    expect(screen.getByRole("button", { name: "Verify and sign in" })).toBeDisabled();
    await user.type(code, "000000");
    await user.click(screen.getByRole("button", { name: "Verify and sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/That code was not accepted/);
    expect(screen.getByLabelText("Verification code")).toHaveValue("");
    await user.type(screen.getByLabelText("Verification code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify and sign in" }));
    expect(await screen.findByRole("heading", { name: "You are all set" }, { timeout: 4000 })).toBeInTheDocument();
  });

  it("offers a recovery code instead of the authenticator code", async () => {
    const { user } = setup({ empty: true });
    await user.type(await toSignIn(user, "me.2fa@unlistd.xyz"), PW);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByLabelText("Verification code");
    await user.click(screen.getByRole("button", { name: "Use a recovery code" }));
    expect(screen.getByLabelText("Recovery code")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use an authenticator code" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByLabelText("Your unlisted password")).toBeInTheDocument();
  });

  it("shows a human readable lockout when rate limited and blocks another try", async () => {
    const { user } = setup({ empty: true });
    await user.type(await toSignIn(user, "ratelimit@unlistd.xyz"), PW);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Too many attempts/);
    const note = await screen.findByTestId("rate-limit");
    expect(note).toHaveTextContent("1 hour 2 minutes");
    expect(note.textContent).not.toMatch(/\d+:\d+/);
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
  });

  it("repairs an unlisted account in the dialog without server settings, including the 2FA step", async () => {
    const { user, backend } = setup({ empty: true });
    await user.type(await toSignIn(user, "me.2fa@unlistd.xyz"), PW);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await user.type(await screen.findByLabelText("Verification code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify and sign in" }));
    await user.click(await screen.findByRole("button", { name: "Open inbox" }, { timeout: 4000 }));
    const acc = (await backend.listAccounts())[0];
    act(() => backend.emit({ type: "account_status", accountId: acc?.id ?? "", status: "auth_error" }));
    await user.click(await screen.findByRole("button", { name: "Sign in again" }));
    const dlg = await screen.findByRole("dialog", { name: /Sign in again/ });
    expect(within(dlg).queryByRole("button", { name: /Server settings/ })).not.toBeInTheDocument();
    await user.type(within(dlg).getByLabelText(/Your unlisted password/), PW);
    await user.click(within(dlg).getByRole("button", { name: "Sign in" }));
    await user.type(await within(dlg).findByLabelText("Verification code"), "123456");
    await user.click(within(dlg).getByRole("button", { name: "Verify and sign in" }));
    expect(await screen.findByText(/Signed in as me.2fa@unlistd.xyz/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Sign in again" })).not.toBeInTheDocument());
  });

  it("settings say signed in via unlisted and the remove confirmation says sign out", async () => {
    const { user } = setup();
    await screen.findByRole("option", { name: /Q3 roadmap/ });
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const dlg = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(dlg).getByText(/Signed in via unlisted/)).toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Remove alex@unlistd.xyz" }));
    const confirm = await screen.findByRole("dialog", { name: /Remove alex@unlistd.xyz/ });
    expect(confirm).toHaveTextContent(/signs you out of unlisted/);
    expect(within(confirm).getByRole("button", { name: "Sign out and remove" })).toBeInTheDocument();
  });
});

describe("OAuth sign-in", () => {
  const toGoogle = async (user: ReturnType<typeof setup>["user"], address: string) => {
    await user.type(await screen.findByLabelText("Email address"), address);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByRole("heading", { name: "Connect your Google account" });
    return screen.findByRole("button", { name: "Sign in with Google" });
  };

  it("signs in with Google: button, waiting state, then the first sync", async () => {
    const { user, backend } = setup({ empty: true, oauthDelay: 700 });
    await user.click(await toGoogle(user, "someone@gmail.com"));
    expect(await screen.findByRole("heading", { name: /Finish signing in in your browser/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open the browser again" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "You are all set" }, { timeout: 4000 })).toBeInTheDocument();
    const [acc] = await backend.listAccounts();
    expect(acc).toMatchObject({ email: "someone@gmail.com", provider: "gmail", auth: "oauth" });
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
  });

  it("offers the provider buttons on the email step without an address", async () => {
    const { user } = setup({ empty: true });
    await user.click(await screen.findByRole("button", { name: "Sign in with Microsoft" }));
    expect(await screen.findByRole("heading", { name: "You are all set" }, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getAllByText("alex.demo@outlook.com").length).toBeGreaterThan(0);
  });

  it("cancel goes back to the button silently and tells the engine", async () => {
    const { user, backend } = setup({ empty: true, oauthDelay: 5000 });
    const spy = vi.spyOn(backend, "cancelOauth");
    await user.click(await toGoogle(user, "someone@gmail.com"));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: "Sign in with Google" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(await backend.listAccounts()).toHaveLength(0);
  });

  it("re-opens the browser with the same request", async () => {
    const { user, backend } = setup({ empty: true, oauthDelay: 5000 });
    const spy = vi.spyOn(backend, "addOauthAccount");
    await user.click(await toGoogle(user, "someone@gmail.com"));
    await user.click(await screen.findByRole("button", { name: "Open the browser again" }));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith({ provider: "google", loginHint: "someone@gmail.com" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Finish signing in in your browser/ })).toBeInTheDocument();
  });

  it("explains a refusal and returns to the button", async () => {
    const { user } = setup({ empty: true });
    await user.click(await toGoogle(user, "denied@gmail.com"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/You didn't allow access/);
    expect(await screen.findByRole("button", { name: "Sign in with Google" })).toBeInTheDocument();
  });

  it("falls back to the password form when OAuth is unavailable", async () => {
    const { user } = setup({ empty: true, oauthUnavailable: true });
    await user.click(await toGoogle(user, "someone@gmail.com"));
    expect(await screen.findByLabelText("App password")).toBeInTheDocument();
    expect(screen.getByText(/not available in this build/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeInTheDocument();
  });

  it("explains unavailability from the address-less button without leaving the email step", async () => {
    const { user } = setup({ empty: true, oauthUnavailable: true });
    await user.click(await screen.findByRole("button", { name: "Sign in with Google" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/not available in this build/);
    expect(screen.getByLabelText("Email address")).toBeInTheDocument();
  });

  it("reports a network failure during sign-in", async () => {
    const { user } = setup({ empty: true });
    await user.click(await toGoogle(user, "offline@gmail.com"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Can't reach the server/);
  });

  it("repairs an OAuth account with Sign in again with Google, and Settings names the provider", async () => {
    const { user, backend } = setup({ empty: true });
    await user.click(await toGoogle(user, "someone@gmail.com"));
    await user.click(await screen.findByRole("button", { name: "Open inbox" }, { timeout: 4000 }));
    const [acc] = await backend.listAccounts();
    const reauth = vi.spyOn(backend, "reauthOauth");
    act(() => backend.emit({ type: "account_status", accountId: acc?.id ?? "", status: "auth_error" }));
    expect(await screen.findByText(/Your Google sign-in has ended/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Sign in again with Google" }));
    const dlg = await screen.findByRole("dialog", { name: /Sign in again/ });
    expect(within(dlg).queryByLabelText(/password/i)).not.toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Sign in again with Google" }));
    expect(reauth).toHaveBeenCalledWith({ accountId: acc?.id });
    expect(await screen.findByText(/Signed in as someone@gmail.com/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Your Google sign-in has ended/)).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await within(await screen.findByRole("dialog", { name: "Settings" })).findByText(/Signed in with Google/)).toBeInTheDocument();
  });
});

describe("links", () => {
  it("confirms an external link with the real host highlighted and opens it through the engine", async () => {
    const { user, backend } = setup();
    const spy = vi.spyOn(backend, "openExternal");
    await screen.findByRole("option", { name: /Q3 roadmap/ });
    act(() => backend.emit({ type: "link_requested", url: "https://xn--pple-43d.com/login?x=1" }));
    const dlg = await screen.findByRole("dialog", { name: /Open this link/ });
    expect(within(dlg).getByText("xn--pple-43d.com").tagName).toBe("STRONG");
    expect(within(dlg).getByText(/international domain name/)).toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Open in browser" }));
    expect(spy).toHaveBeenCalledWith({ url: "https://xn--pple-43d.com/login?x=1" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Open this link/ })).not.toBeInTheDocument());
  });

  it("refuses links that are not http, https or mailto", async () => {
    const { backend } = setup();
    await screen.findByRole("option", { name: /Q3 roadmap/ });
    act(() => backend.emit({ type: "link_requested", url: "javascript:alert(1)" }));
    const dlg = await screen.findByRole("dialog", { name: /Open this link/ });
    expect(within(dlg).getByRole("button", { name: "Open in browser" })).toBeDisabled();
  });
});

describe("account repair", () => {
  it("offers Update password for an auth_error account and reconnects", async () => {
    const { user, backend } = setup();
    await screen.findByRole("option", { name: /Q3 roadmap/ });
    act(() => backend.emit({ type: "account_status", accountId: "acc-gmail", status: "auth_error" }));
    await user.click(await screen.findByRole("button", { name: "Update password" }));
    const dlg = await screen.findByRole("dialog", { name: /Update password/ });
    await user.type(within(dlg).getByLabelText(/New app password/), "fresh-app-pass");
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Updated alex.rivera.design@gmail.com/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Update password" })).not.toBeInTheDocument());
  });
});

describe("compose", () => {
  it("validates recipients, sends, and the message lands in Sent", async () => {
    const { user, backend } = setup();
    await row(/Q3 roadmap/);
    await user.keyboard("c");
    const to = await screen.findByLabelText("To");
    await user.type(to, "broken{Enter}");
    expect(await screen.findByText("Invalid address")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Send/ })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Remove broken" }));
    await user.type(to, "sam@example.org{Enter}");
    await user.type(screen.getByLabelText("Subj"), "Hello from the test");
    expect(screen.getByRole("button", { name: /^Send/ })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /^Send/ }));
    expect(await screen.findByText("Message sent")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New message" })).not.toBeInTheDocument());
    const sent = await backend.search({ query: "Hello from the test", limit: 10 });
    expect(sent.items).toHaveLength(1);
  });

  it("keeps the draft and shows the error when sending fails", async () => {
    const { user } = setup();
    await row(/Q3 roadmap/);
    await user.keyboard("c");
    await user.type(await screen.findByLabelText("To"), "fail@example.org{Enter}");
    await user.type(screen.getByLabelText("Subj"), "Will fail");
    await user.click(screen.getByRole("button", { name: /^Send/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/The mail server reported an error/);
    expect(screen.getByRole("dialog", { name: "New message" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry send" })).toBeEnabled();
  });

  it("forwards with the original attachments carried over", async () => {
    const { user } = setup();
    await user.click(await row(/Brand refresh: round 2 files/));
    await screen.findByRole("heading", { level: 1, name: /Brand refresh/ });
    await user.keyboard("f");
    const dlg = await screen.findByRole("dialog", { name: "Forward" });
    expect(within(dlg).getByLabelText("Subj")).toHaveValue("Fwd: Brand refresh: round 2 files");
    expect(within(dlg).getByText("harbor-brand-round2.pdf")).toBeInTheDocument();
    expect(within(dlg).getByText("palette-v2.png")).toBeInTheDocument();
  });

  it("replies with the sender prefilled and quoted text", async () => {
    const { user } = setup();
    await user.click(await row(/Q3 roadmap review: notes/));
    await screen.findByRole("heading", { level: 1, name: /Q3 roadmap/ });
    await user.keyboard("r");
    const dlg = await screen.findByRole("dialog", { name: "Reply" });
    expect(within(dlg).getByLabelText("Subj")).toHaveValue("Re: Q3 roadmap review: notes and open questions");
    expect(within(dlg).getByRole("button", { name: "Remove ioan@unlistd.xyz" })).toBeInTheDocument();
    expect(within(dlg).getByRole("textbox", { name: "Message body" })).toHaveTextContent(/Three open questions/);
  });

  it("autosaves a draft after typing", async () => {
    const { user, backend } = setup();
    await row(/Q3 roadmap/);
    await user.keyboard("c");
    await user.type(await screen.findByLabelText("Subj"), "Autosave me");
    await screen.findByText(/Draft saved/, undefined, { timeout: 5000 });
    const r = await backend.search({ query: "Autosave me", limit: 5 });
    expect(r.items).toHaveLength(1);
  }, 10_000);
});

describe("search", () => {
  it("searches with Ctrl+K and shows results, Escape returns to the mailbox", async () => {
    const { user } = setup();
    await row(/Q3 roadmap/);
    await user.keyboard("{Control>}k{/Control}");
    await user.keyboard("invoice");
    expect(await screen.findByRole("heading", { level: 1, name: /Search/ })).toBeInTheDocument();
    expect((await screen.findAllByRole("option", { name: /Invoice 2291: payment terms/ })).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("option", { name: /Lena Vogt/ })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(await screen.findByRole("heading", { level: 1, name: "Inbox" })).toBeInTheDocument();
  });

  it("shows a no-results state", async () => {
    const { user } = setup();
    await row(/Q3 roadmap/);
    await user.keyboard("/");
    await user.keyboard("zzzzqqq");
    expect(await screen.findByText("No results")).toBeInTheDocument();
  });
});

describe("settings", () => {
  it("removes an account only after confirmation", async () => {
    const { user, backend } = setup();
    await row(/Q3 roadmap/);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: "Remove alex@harborstudio.eu" }));
    expect(await screen.findByText(/deletes the local copy/)).toBeInTheDocument();
    expect(await backend.listAccounts()).toHaveLength(3);
    await user.click(screen.getByRole("button", { name: "Remove account" }));
    await waitFor(async () => expect(await backend.listAccounts()).toHaveLength(2));
  });

  it("stores UI preferences locally, remote images off by default", async () => {
    const { user } = setup();
    await row(/Q3 roadmap/);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const sw = await screen.findByRole("switch", { name: "Load remote images automatically" });
    expect(sw).toHaveAttribute("aria-checked", "false");
    await user.click(sw);
    expect(JSON.parse(localStorage.getItem("unlisted-mail.prefs.v1") ?? "{}")).toMatchObject({ remoteImages: true });
  });
});
