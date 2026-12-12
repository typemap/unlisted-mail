import { useSyncExternalStore } from "react";

/** matchesMedia with a fallback for environments without matchMedia (jsdom): `fallback`. */
export function useMediaQuery(query: string, fallback = false): boolean {
  return useSyncExternalStore(
    (cb) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const mq = window.matchMedia(query);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : fallback),
    () => fallback,
  );
}

/** Desktop three-pane layout from the md breakpoint (768px). Without matchMedia (tests) it is desktop. */
export const useIsDesktop = (): boolean => useMediaQuery("(min-width: 768px)", true);
