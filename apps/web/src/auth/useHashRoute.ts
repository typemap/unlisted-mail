import { useSyncExternalStore } from "react";

function subscribe(cb: () => void): () => void {
  window.addEventListener("hashchange", cb);
  return () => window.removeEventListener("hashchange", cb);
}

/** The current location hash, re-rendering on change. */
export function useHash(): string {
  return useSyncExternalStore(subscribe, () => window.location.hash, () => "");
}

export type PublicRoute = "login" | "register" | "recover" | "terms";

export function publicRoute(hash: string): PublicRoute {
  if (hash === "#/register") return "register";
  if (hash === "#/recover") return "recover";
  if (hash === "#/terms") return "terms";
  return "login";
}

/** Back to the login screen without leaving a stale fragment in the URL. */
export function goToLogin(): void {
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}
