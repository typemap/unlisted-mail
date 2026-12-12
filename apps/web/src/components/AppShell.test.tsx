import { render, screen, within, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./AppShell";
import type { SessionInfo } from "../api/auth";
import { FakeJmapServer } from "../mail/testing/fakeJmap";
import { fakeFetch } from "../mail/testing/fakeFetch";
import { seedFake } from "../mail/testing/seed";
import type { Seeded } from "../mail/testing/seed";

afterEach(() => vi.unstubAllGlobals());

const session: SessionInfo = {
  user: { id: "u1", login: "admin@example.test", role: "admin" },
  device: null,
  session: { id: "s1", createdAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-08T00:00:00Z", recentAuth: true },
  totpEnabled: false,
};

function stub(server: FakeJmapServer) {
  const f = fakeFetch(server);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : "";
    if (url.endsWith("/health")) return Response.json({ status: "ok" });
    return f(input, init);
  });
}

function mount() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AppShell session={session} />
    </QueryClientProvider>,
  );
}

describe("AppShell without a mailbox", () => {
  it("says so honestly: no folders, no fake messages, Compose unavailable", async () => {
    stub(new FakeJmapServer());
    mount();
    expect(screen.getByRole("navigation", { name: "Mailboxes and folders" })).toBeInTheDocument();
    expect(screen.getByRole("main", { name: "Reading pane" })).toBeInTheDocument();
    const list = await screen.findByRole("region", { name: "Message list" });
    expect(await within(list).findByText("No mailbox connected")).toBeInTheDocument();
    expect(screen.getByText("No message selected")).toBeInTheDocument();
    expect(screen.getAllByRole("separator").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("button", { name: "Compose" })).toBeDisabled();
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("shows an error with a retry when the mailboxes cannot be loaded", async () => {
    const server = new FakeJmapServer();
    server.addAccount("a@x.test");
    server.offline = true;
    stub(server);
    mount();
    const list = await screen.findByRole("region", { name: "Message list" });
    expect(await within(list).findByRole("alert")).toHaveTextContent(/reach the server/i);
    server.offline = false;
    await userEvent.click(within(list).getByRole("button", { name: "Try again" }));
        expect(await within(list).findByText("Your inbox is empty.")).toBeInTheDocument();
  });
});

describe("AppShell with mail", () => {
  let seeded: Seeded;
  beforeEach(() => {
    seeded = seedFake({ inboxCount: 30 });
    stub(seeded.server);
  });

  const list = () => screen.getByRole("listbox", { name: /Inbox, messages/ });
  const options = () => within(list()).getAllByRole("option");

  async function ready() {
    mount();
    await screen.findByRole("listbox", { name: /Inbox, messages/ });
  }

  it("lists real folders with unread counts from the server and the merged unified inbox", async () => {
    await ready();
    const nav = screen.getByRole("navigation", { name: "Folders" });
    const inbox = within(nav).getByRole("button", { name: /^Inbox/ });
    const unread = [...seeded.server.accounts.values()].reduce(
      (n, a) => n + [...a.emails.values()].filter((e) => e.mailboxIds[seeded.server.folder(a, "inbox").id] && !e.keywords["$seen"]).length,
      0,
    );
    expect(within(inbox).getByLabelText(`${unread} unread`)).toBeInTheDocument();
    for (const name of ["Drafts", "Sent", "Archive", "Spam", "Trash", "Starred", "All Mail"]) {
      expect(within(nav).getByRole("button", { name: new RegExp(`^${name}`) })).toBeInTheDocument();
    }
    expect(options().length).toBeGreaterThan(10);
    expect(list()).toHaveAttribute("aria-multiselectable", "true");
    expect(options()[0]).toHaveAttribute("aria-posinset", "1");
  });

  it("keyboard: j and k move through the list and open the message", async () => {
    await ready();
    const u = userEvent.setup();
    await u.click(options()[0]!);
    const first = options()[0]!;
    expect(first).toHaveAttribute("id");
    await u.keyboard("j");
    await waitFor(() => expect(list()).toHaveAttribute("aria-activedescendant", options()[1]!.id));
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(options()[1]!.textContent!.includes("Encrypted") ? "Encrypted" : /./);
    await u.keyboard("k");
    await waitFor(() => expect(list()).toHaveAttribute("aria-activedescendant", options()[0]!.id));
  });

  it("e archives the open message at once (optimistic) and offers undo; the server agrees", async () => {
    await ready();
    const u = userEvent.setup();
    const row = options()[3]!;
    await u.click(row);
    const key = row.getAttribute("data-key")!;
    await u.keyboard("e");
    await waitFor(() => expect(list().querySelector(`[data-key="${key}"]`)).toBeNull());
    expect((await screen.findAllByText(/Archived/)).length).toBeGreaterThan(0);
    const [accountId, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    const acc = seeded.server.accounts.get(accountId)!;
    await waitFor(() => expect(Object.keys(acc.emails.get(id)!.mailboxIds)).toEqual([seeded.server.folder(acc, "archive").id]));
    await u.keyboard("z"); // undo
    await waitFor(() => expect(list().querySelector(`[data-key="${key}"]`)).not.toBeNull());
  });

  it("a refused update is rolled back in the UI and explained", async () => {
    await ready();
    const u = userEvent.setup();
    const row = options()[4]!;
    const key = row.getAttribute("data-key")!;
    seeded.server.rejectUpdatesFor.add(key.slice(key.indexOf(":") + 1));
    await u.click(row);
    await u.keyboard("e");
    await waitFor(() => expect(list().querySelector(`[data-key="${key}"]`)).not.toBeNull());
    expect(await screen.findByRole("alert")).toHaveTextContent(/did not accept the change/i);
  });

  it("s stars, u toggles unread, # moves to Trash", async () => {
    await ready();
    const u = userEvent.setup();
    const row = options()[0]!;
    const key = row.getAttribute("data-key")!;
    const [accountId, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    const acc = seeded.server.accounts.get(accountId)!;
    await u.click(row);
    await u.keyboard("s");
    await waitFor(() => expect(acc.emails.get(id)!.keywords["$flagged"]).toBe(true));
    await u.keyboard("u"); // opening marked it read; u makes it unread again
    await waitFor(() => expect(acc.emails.get(id)!.keywords["$seen"]).toBeFalsy());
    await u.keyboard("#");
    await waitFor(() => expect(Object.keys(acc.emails.get(id)!.mailboxIds)).toEqual([seeded.server.folder(acc, "trash").id]));
  });

  it("shift-click selects a range and shows bulk actions that apply to all of them", async () => {
    await ready();
    const u = userEvent.setup();
    const rows = options();
    await u.click(rows[1]!);
    await u.keyboard("{Shift>}");
    await u.click(rows[3]!);
    await u.keyboard("{/Shift}");
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    expect(screen.getByText("3 messages selected")).toBeInTheDocument();
    const keys = [1, 2, 3].map((i) => rows[i]!.getAttribute("data-key")!);
    await u.click(within(screen.getByRole("toolbar", { name: "Actions for selected messages" })).getByRole("button", { name: "Archive" }));
    await waitFor(() => keys.forEach((k) => expect(list().querySelector(`[data-key="${k}"]`)).toBeNull()));
    await waitFor(() => {
      for (const k of keys) {
        const acc = seeded.server.accounts.get(k.slice(0, k.indexOf(":")))!;
        expect(Object.keys(acc.emails.get(k.slice(k.indexOf(":") + 1))!.mailboxIds)).toEqual([seeded.server.folder(acc, "archive").id]);
      }
    });
  });

  it("ctrl-click toggles a message in the selection; Escape clears it", async () => {
    await ready();
    const u = userEvent.setup();
    const rows = options();
    await u.click(rows[0]!);
    await u.keyboard("{Control>}");
    await u.click(rows[2]!);
    await u.click(rows[4]!);
    await u.keyboard("{/Control}");
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    await u.keyboard("{Escape}");
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it("right-click opens a context menu that can be driven with the keyboard", async () => {
    await ready();
    const u = userEvent.setup();
    fireEvent.contextMenu(options()[1]!, { clientX: 120, clientY: 160 });
    const menu = await screen.findByRole("menu", { name: "Message actions" });
    const items = within(menu).getAllByRole("menuitem").map((i) => i.textContent);
    expect(items.join("|")).toMatch(/Reply.*Reply all.*Forward.*Mark as.*Star.*Archive.*Move to.*Report spam.*Delete/);
    await u.keyboard("{ArrowDown}{ArrowDown}{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("? lists the shortcuts and / focuses search", async () => {
    await ready();
    const u = userEvent.setup();
    await u.click(options()[0]!);
    await u.keyboard("?");
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // dialog stays in the DOM in jsdom but search focus still works from the list
    (document.activeElement as HTMLElement | null)?.blur?.();
    await u.keyboard("/");
    expect(screen.getByRole("searchbox", { name: "Search messages" })).toHaveFocus();
  });

  it("c opens the composer, which is a labelled non-modal dialog and warns that drafts are plaintext on the server", async () => {
    await ready();
    const u = userEvent.setup();
    await u.click(options()[0]!);
    await u.keyboard("c");
    const dlg = await screen.findByRole("dialog", { name: "Message composer" });
    expect(dlg).toHaveAttribute("aria-modal", "false");
    expect(within(dlg).getByLabelText("To")).toHaveFocus();
    expect(within(dlg).getByText("Transport only")).toBeInTheDocument();
  });

  it("search sends a text filter and says that bodies of encrypted mail are not searched", async () => {
    await ready();
    const u = userEvent.setup();
    await u.type(screen.getByRole("searchbox", { name: "Search messages" }), "invoice");
    await waitFor(() => expect(JSON.stringify(seeded.server.requests.at(-1))).toContain('"text":"invoice"'), { timeout: 3000 });
    expect(await screen.findByText(/not searchable/)).toBeInTheDocument();
    expect(options().every((o) => /invoice/i.test(o.textContent ?? ""))).toBe(true);
  });

  it("opens a message in a sandboxed frame without scripts or same-origin and with its own CSP", async () => {
    await ready();
    const u = userEvent.setup();
    await u.click(screen.getAllByRole("option").find((o) => /December issue/.test(o.textContent ?? ""))!);
    const frame = await screen.findByTitle("Message content");
    const sandbox = frame.getAttribute("sandbox")!;
    expect(sandbox).not.toMatch(/allow-scripts|allow-same-origin/);
    const doc = frame.getAttribute("srcdoc")!;
    expect(doc).toContain("default-src 'none'");
    expect(doc).not.toMatch(/<script|onerror|tracker\.example|cdn\.fieldnotes/i);
    expect(screen.getByRole("button", { name: "Load remote images" })).toBeInTheDocument();
    expect(screen.getByText("Transport only")).toBeInTheDocument();
    await u.click(screen.getByRole("button", { name: "Load remote images" }));
    await waitFor(() => expect(frame.getAttribute("srcdoc")).toContain("img-src data: blob: https:"));
    expect(frame.getAttribute("srcdoc")).toContain("https://cdn.fieldnotes.example/banner.png");
  });

  it("shows an OpenPGP message as end-to-end with its own icon and does not pretend to decrypt it", async () => {
    await ready();
    const u = userEvent.setup();
    await u.click(screen.getAllByRole("option").find((o) => /Encrypted: keys/.test(o.textContent ?? ""))!);
    expect(await screen.findByRole("button", { name: /End-to-end encrypted/ })).toBeInTheDocument();
    expect(screen.getByText(/cannot decrypt it yet/)).toBeInTheDocument();
    expect(screen.queryByText("Transport only")).toBeNull();
  });

  it("flags a spoofed sender and failed authentication", async () => {
    await ready();
    const u = userEvent.setup();
    await u.click(screen.getAllByRole("option").find((o) => /confirm your account/.test(o.textContent ?? ""))!);
    const note = await screen.findByRole("note", { name: "Phishing indicators" });
    expect(note).toHaveTextContent(/billing@paypal\.com/);
    expect(note).toHaveTextContent(/Replies go to help@collector\.example/);
    expect(screen.getByText(/SPF fail/)).toBeInTheDocument();
  });

  it("attachments are download links through the contract route; SVG is flagged download-only", async () => {
    await ready();
    const u = userEvent.setup();
    await u.click(screen.getAllByRole("option").find((o) => /Contract amendment/.test(o.textContent ?? ""))!);
    const pdf = await screen.findByRole("link", { name: /amendment-v3\.pdf/ });
    expect(pdf.getAttribute("href")).toMatch(/^\/api\/v1\/jmap\/download\/mbx-[^/]+\/blob-contract\/amendment-v3\.pdf$/);
    expect(pdf).toHaveAttribute("download", "amendment-v3.pdf");
    const svg = screen.getByRole("link", { name: /architecture\.svg/ });
    expect(svg).toHaveAttribute("title", expect.stringMatching(/download-only/));
  });
});
