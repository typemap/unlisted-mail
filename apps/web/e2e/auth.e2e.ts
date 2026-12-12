import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { msToNextStep, totp } from "./totp";

const LOGIN = process.env["E2E_LOGIN"];
const PASSWORD = process.env["E2E_PASSWORD"];
const SHOTS = process.env["E2E_SHOTS"] ?? "test-results/screens";
if (!LOGIN || !PASSWORD) throw new Error("Set E2E_LOGIN and E2E_PASSWORD (throwaway admin)");

let secret = "";
let lastUsedStep = -1;

async function freshCode(): Promise<string> {
  // The server may reject a code replayed within the same 30 s step: wait for a new one if needed.
  if (Math.floor(Date.now() / 30_000) === lastUsedStep) {
    await new Promise((r) => setTimeout(r, msToNextStep() + 500));
  }
  lastUsedStep = Math.floor(Date.now() / 30_000);
  return totp(secret);
}

async function logIn(page: Page, withCode: boolean) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
  await page.getByLabel("Login").fill(LOGIN!);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Continue" }).click();
  if (withCode) {
    const input = page.getByLabel("6-digit code");
    await expect(input).toBeFocused();
    await input.fill(await freshCode()); // auto-submits at 6 digits
  }
  await expect(page.getByRole("navigation", { name: "Mailboxes and folders" }).or(page.getByRole("banner"))).toBeVisible();
}

async function openAccountMenu(page: Page) {
  await page.getByRole("button", { name: new RegExp(LOGIN!.slice(0, 12)) }).click();
}

async function logOut(page: Page) {
  await openAccountMenu(page);
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
}

async function openSettings(page: Page, section?: string) {
  await openAccountMenu(page);
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  if (section) await dialog.getByRole("button", { name: section }).click();
  return dialog;
}

test.describe.configure({ mode: "serial" });

test("desktop 1366x768: login, enrol TOTP, recovery codes, sessions, logout, login with 2FA", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/desktop-01-login.png` });

  // Wrong password: uniform error
  await page.getByLabel("Login").fill(LOGIN!);
  await page.getByLabel("Password").fill("definitely-wrong");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toHaveText(/Login or password is incorrect/);
  await page.screenshot({ path: `${SHOTS}/desktop-02-login-error.png` });

  await logIn(page, false);
  await page.screenshot({ path: `${SHOTS}/desktop-03-shell.png` });

  const dialog = await openSettings(page);
  await expect(dialog.getByRole("heading", { name: "Security" })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/desktop-04-security-off.png` });

  await dialog.getByRole("button", { name: "Set up authenticator app" }).click();
  await expect(dialog.getByRole("img", { name: /QR code/ })).toBeVisible();
  secret = ((await dialog.getByTestId("totp-secret").textContent()) ?? "").replace(/\s/g, "");
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
  await dialog.getByLabel("Code from your app").fill(await freshCode());
  await page.screenshot({ path: `${SHOTS}/desktop-05-enrol.png` });
  await dialog.getByRole("button", { name: "Turn on" }).click();
  await expect(dialog.getByText("Two-factor authentication is on")).toBeVisible();

  await dialog.getByRole("button", { name: "Generate new codes" }).click();
  await dialog.getByRole("button", { name: "Generate", exact: true }).click();
  const codes = dialog.getByRole("list", { name: "Recovery codes" }).getByRole("listitem");
  await expect(codes).toHaveCount(10);
  await expect(dialog.getByRole("alert")).toContainText("will not be shown again");
  await page.screenshot({ path: `${SHOTS}/desktop-06-recovery-codes.png` });
  // Closing is blocked until the user confirms they saved the codes
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("alert").first()).toBeVisible();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("I have saved these codes").check();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(codes).toHaveCount(0);

  await dialog.getByRole("button", { name: "Devices and sessions" }).click();
  await expect(dialog.getByText("This session")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/desktop-07-sessions.png` });

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await logOut(page);
  await logIn(page, true);
  await page.screenshot({ path: `${SHOTS}/desktop-08-after-2fa-login.png` });
  await logOut(page);
});

test("mobile 390x844: login with 2FA, settings list and detail, logout", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/mobile-01-login.png` });
  await page.getByLabel("Login").fill(LOGIN!);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Continue" }).click();
  const input = page.getByLabel("6-digit code");
  await expect(input).toBeFocused();
  await page.screenshot({ path: `${SHOTS}/mobile-02-second-factor.png` });
  await input.fill(await freshCode());
  await expect(page.getByRole("banner")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/mobile-03-shell.png` });

  await page.getByRole("button", { name: /ui-test-/ }).click();
  await page.screenshot({ path: `${SHOTS}/mobile-04-account-menu.png` });
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/mobile-05-settings-list.png` });
  await dialog.getByRole("button", { name: "Devices and sessions" }).click();
  await expect(dialog.getByText("This session")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/mobile-06-sessions.png` });
  await dialog.getByRole("button", { name: "Back to settings sections" }).click();
  await dialog.getByRole("button", { name: /^Security/ }).click();
  await page.screenshot({ path: `${SHOTS}/mobile-07-security.png` });
  await dialog.getByRole("button", { name: "Close settings" }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole("button", { name: /ui-test-/ }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
  await ctx.close();
});
