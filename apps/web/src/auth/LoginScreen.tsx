import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { DURATION, EASE_OUT } from "@pm/ui";
import { ApiError } from "../api/client";
import { postLogin, sessionKey } from "../api/auth";
import { Button, Notice } from "../components/ui";
import { AuthField, PasswordField } from "./AuthFields";
import { AuthHeader, AuthShell, LinkButton, authButtonClass, linkClass } from "./AuthShell";
import { formatClock, useCountdown } from "./useCountdown";

type Step = "credentials" | "totp" | "recovery";

const FALLBACK_RETRY_SECONDS = 60;

function errorText(e: unknown, step: Step): string {
  if (e instanceof ApiError) {
    if (e.isNetwork) return "Can't reach the server. Check your connection and try again.";
    if (e.code === "invalid_credentials") {
      if (step === "totp") return "That code didn't work. Check your authenticator and try again.";
      if (step === "recovery") return "That recovery code didn't work. Check it and try again.";
      return "Login or password is incorrect.";
    }
    if (e.status >= 500) return "The server had a problem. Try again in a moment.";
    return "Something went wrong. Try again.";
  }
  return "Something went wrong. Try again.";
}

export function LoginScreen() {
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>("credentials");
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limitedFor, setLimitedFor] = useState<number | null>(null);
  const { remaining, start, clear } = useCountdown();
  const inFlight = useRef(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const recoveryRef = useRef<HTMLInputElement>(null);
  const loginRef = useRef<HTMLInputElement>(null);

  const limited = remaining > 0;

  // Rate limit over: drop the message, the form is usable again.
  useEffect(() => {
    if (limitedFor !== null && remaining === 0) setLimitedFor(null);
  }, [remaining, limitedFor]);

  useEffect(() => {
    if (step === "totp") codeRef.current?.focus();
    if (step === "recovery") recoveryRef.current?.focus();
    if (step === "credentials") loginRef.current?.focus();
  }, [step]);

  async function submit(override?: { totp?: string }) {
    if (inFlight.current || limited) return; // no double submit
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const payload =
        step === "totp"
          ? { login, password, totp: override?.totp ?? code }
          : step === "recovery"
            ? { login, password, recoveryCode: recovery.trim() }
            : { login, password };
      await postLogin(payload);
      // The session query refetches; the gate swaps this screen for the shell once it resolves.
      await queryClient.invalidateQueries({ queryKey: sessionKey });
    } catch (e) {
      if (e instanceof ApiError && e.code === "second_factor_required" && step === "credentials") {
        setStep("totp");
      } else if (e instanceof ApiError && e.status === 429) {
        const seconds = e.retryAfter ?? FALLBACK_RETRY_SECONDS;
        setLimitedFor(seconds);
        start(seconds);
      } else {
        setError(errorText(e, step));
        if (step === "totp") {
          setCode("");
          codeRef.current?.focus();
        } else if (step === "credentials") {
          setPassword("");
        }
      }
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void submit();
  }

  function onCodeChange(raw: string) {
    // Accepts paste of "123 456", "123-456" and autofill; keeps the first six digits.
    const digits = raw.replace(/\D/g, "").slice(0, 6);
    setCode(digits);
    if (digits.length === 6 && !submitting) void submit({ totp: digits });
  }

  function switchStep(next: Step) {
    setError(null);
    clear();
    setLimitedFor(null);
    setCode("");
    setRecovery("");
    if (next === "credentials") setPassword("");
    setStep(next);
  }

  const heading =
    step === "credentials" ? "Sign in" : step === "totp" ? "Two-factor code" : "Recovery code";
  const submitDisabled = limited;
  const hasNotice = error !== null || limitedFor !== null;
  const noticeId = useId();
  const described = hasNotice ? noticeId : undefined;

  return (
    <AuthShell aside="login">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.div
          key={step}
          initial={{ opacity: 0, x: step === "credentials" ? 0 : 6 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0 }}
          transition={{ duration: DURATION.base, ease: EASE_OUT }}
        >
          <AuthHeader title={heading}>
            {step === "credentials" && (
              <>
                No account?{" "}
                <a href="#/register" className={linkClass}>
                  Create one
                </a>
              </>
            )}
            {step === "totp" && (
              <>
                Signing in as <span className="text-fg-2">{login}</span>. Enter the 6-digit code from your
                authenticator app.
              </>
            )}
            {step === "recovery" && "Enter one of your saved recovery codes. Each code works once."}
          </AuthHeader>

          <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
            {step === "credentials" && (
              <>
                <AuthField
                  ref={loginRef}
                  label="Login"
                  name="username"
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  autoFocus
                  value={login}
                  onChange={(e) => setLogin(e.target.value)}
                  invalid={error !== null}
                  aria-describedby={described}
                  readOnly={submitting}
                />
                <PasswordField
                  label="Password"
                  name="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  invalid={error !== null}
                  aria-describedby={described}
                  readOnly={submitting}
                />
              </>
            )}

            {step === "totp" && (
              <AuthField
                ref={codeRef}
                label="6-digit code"
                name="otp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]*"
                maxLength={12}
                spellCheck={false}
                value={code}
                onChange={(e) => onCodeChange(e.target.value)}
                invalid={error !== null}
                aria-describedby={described}
                readOnly={submitting}
                className="text-center font-mono text-lg tracking-[0.4em]"
                placeholder="000000"
              />
            )}

            {step === "recovery" && (
              <AuthField
                ref={recoveryRef}
                label="Recovery code"
                name="recovery-code"
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={recovery}
                onChange={(e) => setRecovery(e.target.value)}
                invalid={error !== null}
                aria-describedby={described}
                readOnly={submitting}
                className="font-mono"
              />
            )}

            {/* Notices are role="alert": announced once when they appear. */}
            <div id={noticeId} className="empty:hidden">
              {error && <Notice>{error}</Notice>}
              {limitedFor !== null && (
                <Notice>
                  <span className="sr-only">Too many attempts. Try again in {limitedFor} seconds.</span>
                  <span aria-hidden="true">
                    Too many attempts. You can try again in{" "}
                    <span className="font-mono tabular-nums">{formatClock(remaining)}</span>.
                  </span>
                </Notice>
              )}
            </div>

            <Button
              type="submit"
              variant="primary"
              busy={submitting}
              disabled={submitDisabled}
              className={authButtonClass}
            >
              {limited
                ? `Try again in ${formatClock(remaining)}`
                : submitting
                  ? "Signing in…"
                  : step === "credentials"
                    ? "Continue"
                    : "Sign in"}
            </Button>
          </form>

          {step === "credentials" && (
            <p className="m-0 mt-6 text-center text-sm text-fg-3">
              Forgot password?{" "}
              <a href="#/recover" className={linkClass}>
                Recover with your phrase
              </a>
            </p>
          )}

          {step !== "credentials" && (
            <div className="mt-5 flex flex-col items-start gap-2">
              {step === "totp" ? (
                <LinkButton onClick={() => switchStep("recovery")}>Use a recovery code instead</LinkButton>
              ) : (
                <LinkButton onClick={() => switchStep("totp")}>Use an authenticator code instead</LinkButton>
              )}
              <LinkButton onClick={() => switchStep("credentials")}>Back to sign in</LinkButton>
            </div>
          )}
        </motion.div>
      </AnimatePresence>
    </AuthShell>
  );
}
