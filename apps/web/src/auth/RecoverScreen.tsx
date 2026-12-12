import { useState } from "react";
import type { FormEvent } from "react";
import { useId, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "../api/client";
import { fetchRegisterConfig, postRecover, registerConfigKey } from "../api/register";
import { Button, Notice } from "../components/ui";
import { AuthField } from "./AuthFields";
import { AuthHeader, AuthShell, authButtonClass, linkClass } from "./AuthShell";
import { PasswordPair, passwordsValid } from "./PasswordPair";
import { RecoveryPhraseStep } from "./RecoveryPhraseStep";
import { formatClock, useCountdown } from "./useCountdown";
import { goToLogin } from "./useHashRoute";

const FALLBACK_RETRY_SECONDS = 60;
export const PHRASE_WORDS = 12;

/** Accepts spaces, newlines, commas and numbering ("1. word", "2) word"): keeps only the words. */
export function parsePhrase(text: string): string[] {
  return text.toLowerCase().match(/\p{L}+(?:['-]\p{L}+)*/gu) ?? [];
}

function recoverErrorText(e: unknown): string {
  if (!(e instanceof ApiError)) return "Something went wrong. Try again.";
  if (e.isNetwork) return "Can't reach the server. Check your connection and try again.";
  if (e.code === "invalid_recovery") return "The address or the recovery phrase is incorrect.";
  if (e.code === "weak_password") return "That password is too weak. Use a longer, less predictable one.";
  if (e.status >= 500) return "The server had a problem. Try again in a moment.";
  return "Something went wrong. Try again.";
}

export function RecoverScreen() {
  const config = useQuery({
    queryKey: registerConfigKey,
    queryFn: ({ signal }) => fetchRegisterConfig(signal),
    retry: false,
    staleTime: 5 * 60_000,
  });
  const minLength = config.data?.password.minLength ?? 12;

  const [login, setLogin] = useState("");
  const [phrase, setPhrase] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newPhrase, setNewPhrase] = useState<string[] | null>(null);
  const { remaining, start, clear } = useCountdown();
  const inFlight = useRef(false);
  const countId = useId();

  const words = parsePhrase(phrase);
  const valid =
    login.trim().length > 0 && words.length === PHRASE_WORDS && passwordsValid(password, confirm, minLength);
  const limited = remaining > 0;


  async function submit() {
    if (inFlight.current || !valid || limited) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    clear();
    try {
      const r = await postRecover({ login: login.trim().toLowerCase(), recoveryPhrase: words, newPassword: password });
      setPhrase("");
      setPassword("");
      setConfirm("");
      setNewPhrase(r.recoveryPhrase);
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) start(e.retryAfter ?? FALLBACK_RETRY_SECONDS);
      else setError(recoverErrorText(e));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void submit();
  }

  if (newPhrase) {
    return (
      <AuthShell aside="recover">
        <RecoveryPhraseStep
          words={newPhrase}
          address={login.trim().toLowerCase()}
          heading="Password reset"
          intro="Your password is changed and every other session was signed out. This is your new recovery phrase: the old one no longer works. Save the new one now."
          continueLabel="Back to sign in"
          onContinue={goToLogin}
        />
      </AuthShell>
    );
  }

  return (
    <AuthShell aside="recover">
      <AuthHeader title="Reset your password">
        Enter your address and the 12-word recovery phrase you saved when you created the account.
      </AuthHeader>

      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
        <AuthField
          label="Address"
          name="username"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
          autoFocus
          placeholder="name@unlistd.xyz"
          value={login}
          onChange={(e) => setLogin(e.target.value)}
          readOnly={submitting}
        />

        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${countId}-phrase`} className="text-sm font-medium text-fg-2">
            Recovery phrase
          </label>
          <textarea
            id={`${countId}-phrase`}
            name="recovery-phrase"
            rows={3}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            readOnly={submitting}
            aria-describedby={countId}
            className="w-full resize-y rounded-[10px] border border-line-strong/70 bg-app px-3 py-2.5 font-mono text-sm text-fg placeholder:text-fg-off hover:border-fg-off"
          />
          <p id={countId} className="m-0 text-xs text-fg-3" aria-live="polite">
            {words.length} of {PHRASE_WORDS} words. Spaces, new lines and numbers are fine.
          </p>
        </div>

        <PasswordPair
          password={password}
          confirm={confirm}
          onPassword={setPassword}
          onConfirm={setConfirm}
          minLength={minLength}
          readOnly={submitting}
          passwordLabel="New password"
        />

        <div className="empty:hidden">
          {error && <Notice>{error}</Notice>}
          {limited && (
            <Notice>
              <span className="sr-only">Too many attempts. Try again later.</span>
              <span aria-hidden="true">
                Too many attempts. You can try again in{" "}
                <span className="font-mono tabular-nums">{formatClock(remaining)}</span>.
              </span>
            </Notice>
          )}
        </div>

        <Button type="submit" variant="primary" busy={submitting} disabled={limited || (!valid && !submitting)} className={authButtonClass}>
          {limited ? `Try again in ${formatClock(remaining)}` : submitting ? "Resetting…" : "Reset password"}
        </Button>
      </form>

      <p className="m-0 mt-6 text-center text-sm text-fg-3">
        <a href="#/" onClick={(e) => (e.preventDefault(), goToLogin())} className={linkClass}>
          Back to sign in
        </a>
      </p>
    </AuthShell>
  );
}
