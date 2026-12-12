export const PACKAGE_NAME = "@pm/ui" as const;

/** Security states of a message/mailbox. Always render icon + label, never colour alone. */
export const SECURITY_STATES = {
  transport: { label: "Transport only", token: "--sec-transport" },
  rest: { label: "Encrypted at rest", token: "--sec-rest" },
  e2e: { label: "End-to-end encrypted", token: "--sec-e2e" },
} as const;
export type SecurityState = keyof typeof SECURITY_STATES;

/** Motion durations in seconds (for Motion.dev), mirroring the CSS tokens. */
export const DURATION = { fast: 0.1, base: 0.15, slow: 0.22 } as const;
export const EASE_OUT = [0.2, 0, 0, 1] as const;

export type Theme = "dark" | "light" | "system";
/** Applies a theme to <html>; "system" removes the attribute so prefers-color-scheme decides. */
export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement): void {
  if (theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
}
