import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchSession, sessionKey } from "../api/auth";
import { ApiError, setUnauthenticatedHandler } from "../api/client";
import { AppShell } from "../components/AppShell";
import { Button, Spinner } from "../components/ui";
import { LoginScreen } from "./LoginScreen";
import { RecoverScreen } from "./RecoverScreen";
import { RegisterScreen } from "./RegisterScreen";
import { TermsScreen } from "./TermsScreen";
import { publicRoute, useHash } from "./useHashRoute";
import { useSignedOut } from "./useSignedOut";

/** Unauthenticated -> login screen. Authenticated -> the app shell. */
export function AuthGate() {
  const signedOut = useSignedOut();
  const hash = useHash();
  // Registration sets the session cookie before the recovery phrase is saved. While the phrase is on screen
  // the shell must not take over (a window-focus refetch would otherwise swap the screen and lose the phrase).
  const [phraseShown, setPhraseShown] = useState(false);
  const q = useQuery({
    queryKey: sessionKey,
    queryFn: ({ signal }) => fetchSession(signal),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });

  // Any later 401 (idle expiry, revoked elsewhere) bounces to the login screen without a reload.
  useEffect(() => {
    setUnauthenticatedHandler(signedOut);
    return () => setUnauthenticatedHandler(null);
  });

  if (q.data && !phraseShown) return <AppShell session={q.data} />;
  if (q.data === null || phraseShown) {
    switch (publicRoute(hash)) {
      case "register":
        return <RegisterScreen onPhraseShown={setPhraseShown} />;
      case "recover":
        return <RecoverScreen />;
      case "terms":
        return <TermsScreen />;
      default:
        return <LoginScreen />;
    }
  }

  if (q.isError) {
    const offline = q.error instanceof ApiError && q.error.isNetwork;
    return (
      <main className="grid h-full place-items-center bg-app px-5">
        <div className="w-full max-w-[19rem]" role="alert">
          <h1 className="m-0 mb-1 text-xl font-semibold tracking-tight">
            {offline ? "Can't reach the server" : "The server had a problem"}
          </h1>
          <p className="m-0 mb-4 text-xs text-fg-3">
            {offline
              ? "Check your connection. Nothing was lost."
              : "Your session could not be checked. Try again in a moment."}
          </p>
          <Button onClick={() => void q.refetch()} busy={q.isFetching}>
            Try again
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main className="grid h-full place-items-center bg-app">
      <Spinner label="Loading…" />
    </main>
  );
}
