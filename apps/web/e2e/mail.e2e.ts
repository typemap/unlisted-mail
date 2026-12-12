import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { installGateway } from "./gateway";
import type { Gateway } from "./gateway";

/**
 * Mail UI against the contract double (src/mail/testing/fakeJmap.ts), which enforces the gateway rules of
 * docs/API_MAIL.md. The Worker is not involved: this proves the client, not the integration. Run only this file:
 *   pnpm exec playwright test e2e/mail.e2e.ts      (needs `pnpm --filter @pm/web dev` on 127.0.0.1:5173)
 */

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

let gw: Gateway;

async function open(page: Page, inboxCount = 60) {
  gw = await installGateway(page, { inboxCount });
  await page.goto("/");
  await expect(page.getByRole("listbox", { name: /Inbox, messages/ })).toBeVisible();
}

const row = (page: Page, name: RegExp) => page.getByRole("option", { name }).first();

test.describe("desktop", () => {
  test.use({ viewport: { width: 1366, height: 768 } });

  test("read a message, reply, and see the reply in Sent", async ({ page }) => {
    await open(page);
    await row(page, /Contract amendment v3/).click();
    await expect(page.getByRole("heading", { level: 1, name: /Contract amendment v3/ })).toBeVisible();
    await page.getByRole("button", { name: "Reply", exact: true }).first().click();
    const composer = page.getByRole("dialog", { name: "Message composer" });
    await expect(composer).toBeVisible();
    await expect(composer.getByLabel("Subject")).toHaveValue(/^Re: Contract amendment v3/);
    await composer.getByLabel("Message body").fill("Looks good, signing today.");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(composer).toBeHidden();
    // "sent" is only shown after the submission succeeded: the double recorded one message
    expect(gw.server.sent).toHaveLength(1);
    await page.getByRole("navigation", { name: "Folders" }).getByRole("button", { name: /^Sent/ }).click();
    await expect(row(page, /Re: Contract amendment v3/)).toBeVisible();
  });

  test("reply to a message with a non-standard Message-ID sends (invalid threading ids are dropped)", async ({ page }) => {
    gw = await installGateway(page, { inboxCount: 10 });
    const acc = gw.server.accounts.get(gw.ids.a)!;
    gw.server.deliver(acc, { subject: "Odd id message", from: { name: "Odd", email: "odd@sender.example" }, messageId: ["<bad id@@x>"], references: ["junk"] });
    await page.goto("/");
    await expect(page.getByRole("listbox", { name: /Inbox, messages/ })).toBeVisible();
    await row(page, /Odd id message/).click();
    await page.getByRole("button", { name: "Reply", exact: true }).first().click();
    const composer = page.getByRole("dialog", { name: "Message composer" });
    await composer.getByLabel("Message body").fill("Got it.");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(composer).toBeHidden();
    expect(gw.server.sent).toHaveLength(1);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("compose with an attachment, uploaded before sending", async ({ page }) => {
    await open(page);
    await page.keyboard.press("c");
    const composer = page.getByRole("dialog", { name: "Message composer" });
    await expect(composer.getByLabel("To")).toBeFocused();
    await composer.getByLabel("To").fill("marta@northwind.example");
    await composer.getByLabel("To").press("Enter");
    await composer.getByLabel("Subject").fill("Report");
    await composer.getByLabel("Message body").fill("See attached.");
    await composer.locator('input[type="file"]').setInputFiles({ name: "report.txt", mimeType: "text/plain", buffer: Buffer.from("hello report") });
    await expect(composer.getByRole("list", { name: "Attachments" })).toContainText("report.txt");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(composer).toBeHidden();
    expect(gw.server.sent).toHaveLength(1);
    const rec = gw.server.sent[0];
    const email = rec ? gw.server.accounts.get(rec.accountId)?.emails.get(rec.emailId) : undefined;
    expect(email?.attachments.map((a) => a.name)).toEqual(["report.txt"]);
  });

  test("a double click on Send submits exactly once", async ({ page }) => {
    await open(page);
    await page.keyboard.press("c");
    const composer = page.getByRole("dialog", { name: "Message composer" });
    await composer.getByLabel("To").fill("marta@northwind.example");
    await composer.getByLabel("To").press("Enter");
    await composer.getByLabel("Subject").fill("Once");
    await composer.getByLabel("Message body").fill("x");
    await composer.getByRole("button", { name: "Send", exact: true }).dblclick();
    await expect(composer).toBeHidden();
    expect(gw.server.sent).toHaveLength(1);
  });

  async function startMessage(page: Page, to: string, subject: string) {
    await page.keyboard.press("c");
    const composer = page.getByRole("dialog", { name: "Message composer" });
    await composer.getByLabel("To").fill(to);
    await composer.getByLabel("To").press("Enter");
    await composer.getByLabel("Subject").fill(subject);
    await composer.getByLabel("Message body").fill("Body");
    return composer;
  }

  test("a sender the gateway forbids (forbiddenFrom) shows a specific error, sends nothing and keeps the draft", async ({ page }) => {
    gw = await installGateway(page, { inboxCount: 5 });
    // An identity the mailbox is no longer allowed to send as (e.g. a deactivated alias).
    gw.server.accounts.get(gw.ids.a)!.identities.push({ id: "ident-stale", name: "CEO", email: "ceo@elsewhere.test" });
    await page.goto("/");
    await expect(page.getByRole("listbox", { name: /Inbox, messages/ })).toBeVisible();
    const composer = await startMessage(page, "marta@northwind.example", "Stale sender");
    await composer.getByLabel("From").selectOption({ value: "ident-stale" });
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(composer.getByRole("alert")).toContainText("This address is not authorized as a sender");
    await expect(composer).toBeVisible();
    expect(gw.server.sent).toHaveLength(0);
    // the text is still there and ends up as the (only) draft
    await expect(composer.getByLabel("Message body")).toHaveText("Body");
    await expect
      .poll(() => {
        const acc = gw.server.accounts.get(gw.ids.a)!;
        const dr = gw.server.folder(acc, "drafts").id;
        return [...acc.emails.values()].filter((e) => e.subject === "Stale sender" && e.mailboxIds[dr]).length;
      })
      .toBe(1);
    // switching back to a valid sender lets the same composer send
    await composer.getByLabel("From").selectOption({ index: 0 });
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(composer).toBeHidden();
    expect(gw.server.sent).toHaveLength(1);
  });

  test("more than 50 recipients is refused in the composer before any request", async ({ page }) => {
    await open(page, 5);
    const many = Array.from({ length: 51 }, (_, i) => `r${i}@bulk.example`).join(", ");
    const composer = await startMessage(page, many, "Bulk");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(composer.getByRole("alert")).toContainText("at most 50 recipients");
    expect(gw.server.sent).toHaveLength(0);
    // autosave may have run, but nothing was submitted
    expect(gw.server.requests.filter((r) => r.methodCalls.some((c) => c[0] === "EmailSubmission/set"))).toHaveLength(0);
  });

  test("the daily sending budget (429 send_budget_exceeded) is explained and the message is kept", async ({ page }) => {
    await open(page, 5);
    // Both mailboxes: the composer may default to either.
    gw.server.sendBudget.set(gw.ids.a, 0);
    gw.server.sendBudget.set(gw.ids.b, 0);
    gw.server.budgetRetryAfter = 3 * 3600;
    const composer = await startMessage(page, "marta@northwind.example", "Over budget");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(composer.getByRole("alert")).toContainText("Daily sending limit reached");
    await expect(composer.getByRole("alert")).toContainText("in about 3 hours");
    await expect(composer).toBeVisible();
    expect(gw.server.sent).toHaveLength(0);
  });

  test("bulk archive: range select, archive, and the server agrees", async ({ page }) => {
    await open(page);
    const options = page.getByRole("option");
    await options.nth(1).click();
    await options.nth(3).click({ modifiers: ["Shift"] });
    await expect(page.getByText("3 selected")).toBeVisible();
    const keys = await Promise.all([1, 2, 3].map((i) => options.nth(i).getAttribute("data-key")));
    await page.getByRole("toolbar", { name: "Actions for selected messages" }).getByRole("button", { name: "Archive" }).click();
    for (const k of keys) await expect(page.locator(`[data-key="${k}"]`)).toHaveCount(0);
    await expect
      .poll(() =>
        keys.every((k) => {
          const [acc, id] = [k!.slice(0, k!.indexOf(":")), k!.slice(k!.indexOf(":") + 1)];
          const a = gw.server.accounts.get(acc);
          const e = a?.emails.get(id);
          return !!a && !!e && Object.keys(e.mailboxIds).join() === gw.server.folder(a, "archive").id;
        }),
      )
      .toBe(true);
  });

  test("keyboard: j/k move, e archives, ? shows the shortcuts", async ({ page }) => {
    await open(page);
    await row(page, /./).click();
    const list = page.getByRole("listbox", { name: /Inbox, messages/ });
    const before = await list.getAttribute("aria-activedescendant");
    await page.keyboard.press("j");
    await expect.poll(() => list.getAttribute("aria-activedescendant")).not.toBe(before);
    await page.keyboard.press("e");
    await expect(page.getByText(/Archived/).first()).toBeVisible();
    await page.keyboard.press("?");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeHidden();
  });

  test("remote images stay blocked until consent; the frame is sandboxed", async ({ page }) => {
    const requested: string[] = [];
    page.on("request", (r) => {
      if (/fieldnotes\.example|tracker\.example/.test(r.url())) requested.push(r.url());
    });
    await page.route(/https:\/\/(cdn\.fieldnotes|tracker)\.example\/.*/, (route) => route.fulfill({ body: PNG, contentType: "image/png" }));
    await open(page);
    await row(page, /December issue/).click();
    const frame = page.locator('iframe[title="Message content"]');
    await expect(frame).toBeVisible();
    const sandbox = (await frame.getAttribute("sandbox")) ?? "";
    expect(sandbox).not.toMatch(/allow-scripts|allow-same-origin/);
    await expect(page.getByRole("button", { name: "Load remote images" })).toBeVisible();
    await page.waitForTimeout(500);
    expect(requested).toEqual([]);
    await page.getByRole("button", { name: "Load remote images" }).click();
    await expect.poll(() => requested.length).toBeGreaterThan(0);
  });

  test("a link in a message goes through the confirmation page and shows its real target", async ({ page, context }) => {
    await open(page);
    await row(page, /December issue/).click();
    const frame = page.frameLocator('iframe[title="Message content"]');
    const popup = context.waitForEvent("page");
    await frame.getByRole("link", { name: /online|fieldnotes/i }).first().click();
    const tab = await popup;
    await expect(tab).toHaveURL(/#\/open\?u=/);
    await expect(tab.getByRole("link", { name: "Open link" })).toBeVisible();
    await expect(tab.getByText(/fieldnotes\.example/).first()).toBeVisible();
  });
});

test.describe("mobile 390", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("list first, message replaces it, composer is full screen, nothing overflows", async ({ page }) => {
    await open(page);
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(await overflow()).toBeLessThanOrEqual(0);
    await expect(page.getByRole("button", { name: "Open folders" })).toBeVisible();
    await row(page, /Contract amendment v3/).tap();
    await expect(page.getByRole("heading", { level: 1, name: /Contract amendment v3/ })).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "Reply", exact: true }).first().tap();
    const composer = page.getByRole("dialog", { name: "Message composer" });
    await expect(composer).toBeVisible();
    const box = await composer.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(388);
    expect(box?.height).toBeGreaterThanOrEqual(800);
    await page.screenshot({ path: "test-results/mobile-composer.png" });
  });

  test("folder drawer opens and selects a folder", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Open folders" }).tap();
    await page.getByRole("navigation", { name: "Folders" }).getByRole("button", { name: /^Sent/ }).tap();
    await expect(page.getByRole("listbox", { name: /Sent, messages/ })).toBeVisible();
  });
});
