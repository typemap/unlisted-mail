import { useSyncExternalStore } from "react";

export interface Prefs {
  /** Load remote images automatically when a message opens. Off by default. */
  remoteImages: boolean;
  /** Show an in-app notice for new mail. (Windows notifications are raised by the engine.) */
  notifications: boolean;
  theme: "dark" | "light";
}

const KEY = "unlisted-mail.prefs.v1";
const DEFAULTS: Prefs = { remoteImages: false, notifications: true, theme: "dark" };

function read(): Prefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULTS;
    const p = JSON.parse(raw) as Partial<Prefs>;
    return {
      remoteImages: p.remoteImages === true,
      notifications: p.notifications !== false,
      theme: p.theme === "light" ? "light" : "dark",
    };
  } catch {
    return DEFAULTS;
  }
}

let current = read();
const listeners = new Set<() => void>();

export function getPrefs(): Prefs {
  return current;
}

export function setPrefs(patch: Partial<Prefs>): void {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* storage unavailable: keep in memory */
  }
  applyTheme(current.theme);
  listeners.forEach((l) => l());
}

export function applyTheme(theme: Prefs["theme"]): void {
  if (theme === "light") document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
}

/** Test hook. */
export function reloadPrefs(): void {
  current = read();
  listeners.forEach((l) => l());
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    () => current,
  );
}
