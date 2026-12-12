import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { reloadPrefs } from "../lib/prefs";

// jsdom lacks these.
Element.prototype.scrollTo = () => undefined;
Element.prototype.scrollIntoView = () => undefined;
// Desktop-sized window: min-width queries match, max-width ones do not.
window.matchMedia = (q: string) =>
  ({
    matches: q.includes("min-width"),
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    onchange: null,
    dispatchEvent: () => false,
  }) as unknown as MediaQueryList;
class RO {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= RO;

afterEach(() => {
  cleanup();
  localStorage.clear();
  reloadPrefs();
});
