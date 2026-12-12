import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CaretDown, Check, CircleNotch, WarningCircle } from "@phosphor-icons/react";
import { ApiError } from "../api/client";
import { sessionKey } from "../api/auth";
import {
  POW_RETRY_CODES,
  checkUsername,
  fetchRegisterConfig,
  postRegister,
  registerConfigKey,
  registerErrorText,
} from "../api/register";
import type { RegisterConfig, RegisterResult } from "../api/register";
import { Button, Notice, Spinner } from "../components/ui";
import { AuthField } from "./AuthFields";
import { AuthHeader, AuthShell, LinkButton, authButtonClass, linkClass } from "./AuthShell";
import { PasswordPair, passwordsValid } from "./PasswordPair";
import { RecoveryPhraseStep } from "./RecoveryPhraseStep";
import { PowCancelled } from "./pow";
import { formatClock, useCountdown } from "./useCountdown";
import { goToLogin } from "./useHashRoute";
import { usePowTicket } from "./usePowTicket";

const FALLBACK_RETRY_SECONDS = 60;
export const AVAILABILITY_DEBOUNCE_MS = 400;

type Availability =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available" }
  | { kind: "invalid"; message: string }
  | { kind: "taken" | "reserved" | "error" | "rule" };

const INVALID_TEXT = "Letters, numbers and . _ - only. Start and end with a letter or number.";

/** Local rule check from the server-provided limits; null = looks valid. */
export function usernameRuleError(u: string, cfg: RegisterConfig["username"]): string | null {
  if (u.length < cfg.min) return `Use at least ${cfg.min} characters.`;
  if (u.length > cfg.max) return `Use at most ${cfg.max} characters.`;
  let re: RegExp;
  try {
    re = new RegExp(cfg.pattern);
  } catch {
    re = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
  }
  if (!re.test(u)) return INVALID_TEXT;
  if (/[._-]{2}/.test(u)) return "No two separators in a row.";
  return null;
}

function useAvailability(
  username: string,
  domain: string,
  cfg: RegisterConfig["username"] | undefined,
): Availability {
  const [result, setResult] = useState<{ value: string; a: Availability } | null>(null);
  // The answer belongs to the whole address: a new domain invalidates it and triggers a re-check.
  const key = `${username}@${domain}`;
  const rule = cfg && username ? usernameRuleError(username, cfg) : null;

  useEffect(() => {
    if (!username || !cfg) return;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      const ruleErr = usernameRuleError(username, cfg);
      if (ruleErr) {
        setResult({ value: key, a: { kind: "invalid", message: ruleErr } });
        return;
      }
      checkUsername(username, domain, ctrl.signal).then(
        (r) =>
          setResult({
            value: key,
            a: r.available
              ? { kind: "available" }
              : r.reason === "invalid"
                ? { kind: "invalid", message: INVALID_TEXT }
                : { kind: r.reason ?? "taken" },
          }),
        (e: unknown) => {
          if (e instanceof DOMException && e.name === "AbortError") return;
          setResult({ value: key, a: { kind: "error" } });
        },
      );
    }, AVAILABILITY_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [username, domain, key, cfg]);

  if (!username) return { kind: "idle" };
  if (result?.value === key) return result.a;
  return rule ? { kind: "rule" } : { kind: "checking" };
}

export function RegisterScreen({ onPhraseShown }: { onPhraseShown: (shown: boolean) => void }) {
  const queryClient = useQueryClient();
  const config = useQuery({
    queryKey: registerConfigKey,
    queryFn: ({ signal }) => fetchRegisterConfig(signal),
    retry: false,
    staleTime: 5 * 60_000,
  });
  const cfg = config.data;

  const domains = cfg ? domainList(cfg) : [];
  const [chosenDomain, setChosenDomain] = useState<string | null>(null);
  const domain = chosenDomain && domains.includes(chosenDomain) ? chosenDomain : (domains[0] ?? "");

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [terms, setTerms] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RegisterResult | null>(null);
  const { remaining, start, clear } = useCountdown();
  const pow = usePowTicket();
  const inFlight = useRef(false);
  const usernameId = useId();
  const noteId = useId();
  const termsId = useId();

  const availability = useAvailability(username, domain, cfg?.username);
  const minLength = cfg?.password.minLength ?? 12;
  const formValid =
    availability.kind === "available" && passwordsValid(password, confirm, minLength) && terms;
  const limited = remaining > 0;

  // Start the proof-of-work as soon as the form is valid, so it is usually done by the time the user submits.
  const { warm, cancel } = pow;
  useEffect(() => {
    if (formValid) warm();
  }, [formValid, warm]);

  async function submit() {
    if (inFlight.current || !formValid || limited || !cfg) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    clear();
    try {
      let res: RegisterResult | null = null;
      for (let attempt = 0; res === null; attempt++) {
        const ticket = await pow.obtain();
        try {
          res = await postRegister({
            username,
            domain,
            password,
            acceptTerms: true,
            challenge: ticket.challenge,
            counter: ticket.counter,
          });
        } catch (e) {
          pow.discard(); // a challenge is single-use whatever the outcome
          if (e instanceof ApiError && POW_RETRY_CODES.has(e.code) && attempt === 0) continue;
          throw e;
        }
      }
      pow.discard();
      setPassword("");
      setConfirm("");
      onPhraseShown(true); // keep this screen up: the session now exists but the phrase is not saved yet
      setResult(res);
    } catch (e) {
      if (e instanceof PowCancelled || (e instanceof DOMException && e.name === "AbortError")) return;
      if (e instanceof ApiError && e.status === 429) {
        start(e.retryAfter ?? FALLBACK_RETRY_SECONDS);
      } else if (e instanceof ApiError && e.code === "invalid_domain") {
        // The list changed under us: reload it so the picker only offers valid domains.
        setChosenDomain(null);
        void queryClient.invalidateQueries({ queryKey: registerConfigKey });
        setError(registerErrorText(e));
      } else if (e instanceof ApiError && e.code === "registration_closed") {
        void queryClient.invalidateQueries({ queryKey: registerConfigKey });
      } else {
        setError(
          e instanceof ApiError ? registerErrorText(e) : "The verification failed. Try again.",
        );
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

  async function finish() {
    // Load the session first so the login screen never flashes between the phrase and the mailbox.
    await queryClient.invalidateQueries({ queryKey: sessionKey });
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    onPhraseShown(false);
  }

  if (result) {
    return (
      <AuthShell aside="register" domain={result.mailbox.address.split("@")[1] ?? domain}>
        <RecoveryPhraseStep
          words={result.recoveryPhrase}
          address={result.mailbox.address}
          intro={`Your address is ${result.mailbox.address}. These 12 words are the only way back in if you forget your password. We can't show them again or reset them for you.`}
          continueLabel="Continue to my mailbox"
          onContinue={() => void finish()}
        />
      </AuthShell>
    );
  }

  if (config.isPending) {
    return (
      <AuthShell aside="register">
        <Spinner label="Loading…" />
      </AuthShell>
    );
  }

  if (config.isError || !cfg) {
    const offline = config.error instanceof ApiError && config.error.isNetwork;
    return (
      <AuthShell aside="register">
        <div role="alert">
          <AuthHeader title={offline ? "Can't reach the server" : "Sign-up is unavailable"}>
            {offline ? "Check your connection and try again." : "Try again in a moment."}
          </AuthHeader>
          <Button onClick={() => void config.refetch()} busy={config.isFetching} className={authButtonClass}>
            Try again
          </Button>
        </div>
      </AuthShell>
    );
  }

  if (!cfg.open) {
    return (
      <AuthShell aside="register" domain={cfg.domain}>
        <AuthHeader title="Sign-up is closed">
          New accounts can't be created right now. If you already have an account, you can sign in.
        </AuthHeader>
        <a href="#/" onClick={(e) => (e.preventDefault(), goToLogin())} className={`text-sm ${linkClass}`}>
          Back to sign in
        </a>
      </AuthShell>
    );
  }

  const waitingOnPow = submitting && pow.status !== "ready";
  const progressPct = Math.round(pow.progress * 100);
  const usernameInvalid = ["taken", "reserved", "invalid"].includes(availability.kind);

  return (
    <AuthShell aside="register" domain={domain}>
      <AuthHeader title="Create your account">
        Already have an account?{" "}
        <a href="#/" onClick={(e) => (e.preventDefault(), goToLogin())} className={linkClass}>
          Sign in
        </a>
      </AuthHeader>

      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <AuthField
            id={usernameId}
            label="Username"
            name="username"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            autoFocus
            maxLength={cfg.username.max + 8}
            value={username}
            onChange={(e) => setUsername(e.target.value.trim().toLowerCase())}
            readOnly={submitting}
            aria-describedby={noteId}
            invalid={usernameInvalid}
            suffix={
              domains.length > 1 ? (
                <DomainPicker domains={domains} value={domain} onChange={setChosenDomain} disabled={submitting} />
              ) : (
                `@${domain}`
              )
            }
          />
          <p id={noteId} aria-live="polite" className="m-0 flex min-h-4 items-start gap-1.5 text-xs">
            <AvailabilityNote a={availability} cfg={cfg} />
          </p>
        </div>

        <PasswordPair
          password={password}
          confirm={confirm}
          onPassword={setPassword}
          onConfirm={setConfirm}
          minLength={minLength}
          readOnly={submitting}
        />

        <div className="flex items-start gap-2.5 text-sm text-fg-2">
          <input
            id={termsId}
            type="checkbox"
            checked={terms}
            onChange={(e) => setTerms(e.target.checked)}
            disabled={submitting}
            className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
          />
          <label htmlFor={termsId} className="cursor-pointer">
            I accept the{" "}
            <a href="#/terms" target="_blank" rel="noopener" className={linkClass}>
              terms of use<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </label>
        </div>

        <div className="empty:hidden">
          {error && <Notice>{error}</Notice>}
          {limited && (
            <Notice>
              <span className="sr-only">Too many sign-ups from here. Try again later.</span>
              <span aria-hidden="true">
                Too many sign-ups from this network. You can try again in{" "}
                <span className="font-mono tabular-nums">{formatClock(remaining)}</span>.
              </span>
            </Notice>
          )}
        </div>

        <div className="flex flex-col gap-3">
          <Button
            type="submit"
            variant="primary"
            busy={submitting}
            disabled={limited || (!formValid && !submitting)}
            className={authButtonClass}
          >
            {limited
              ? `Try again in ${formatClock(remaining)}`
              : submitting
                ? waitingOnPow
                  ? "Verifying…"
                  : "Creating account…"
                : "Create account"}
          </Button>
          <div aria-live="polite" className="empty:hidden">
            {waitingOnPow && (
              <div className="flex items-center gap-3">
                <div
                  role="progressbar"
                  aria-label="Verification progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressPct}
                  className="h-1 flex-1 overflow-hidden rounded-full bg-active"
                >
                  <div
                    className="h-full bg-accent transition-[width] duration-150"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <span className="sr-only">Verifying, this takes a few seconds.</span>
                <LinkButton onClick={cancel}>Cancel</LinkButton>
              </div>
            )}
          </div>
          <p className="m-0 text-center text-xs text-fg-3">
            No email or phone number needed. You get a 12-word recovery phrase instead.
          </p>
        </div>
      </form>
    </AuthShell>
  );
}

/** The selectable mail domains; the first is the default. Older servers send only `domain`. */
export function domainList(cfg: RegisterConfig): string[] {
  const list = cfg.domains?.length ? cfg.domains : [cfg.domain];
  return [...new Set(list)];
}

/** Native select: keyboard, screen reader and mobile pickers for free. Sits in the field group as its suffix. */
function DomainPicker({
  domains,
  value,
  onChange,
  disabled,
}: {
  domains: string[];
  value: string;
  onChange: (d: string) => void;
  disabled: boolean;
}) {
  return (
    <span className="relative flex items-center">
      <select
        aria-label="Domain"
        name="domain"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="h-full max-w-[11.5rem] cursor-pointer appearance-none truncate bg-transparent py-0 pl-3 pr-8 text-sm text-fg-2 outline-none! hover:text-fg disabled:cursor-default"
      >
        {domains.map((d) => (
          <option key={d} value={d}>
            @{d}
          </option>
        ))}
      </select>
      <CaretDown size={12} weight="bold" aria-hidden="true" className="pointer-events-none absolute right-3 text-fg-3" />
    </span>
  );
}

function AvailabilityNote({ a, cfg }: { a: Availability; cfg: RegisterConfig }) {
  const u = cfg.username;
  switch (a.kind) {
    case "idle":
    case "rule":
      return (
        <span className="text-fg-3">
          {u.min}–{u.max} characters: letters, numbers and . _ -
        </span>
      );
    case "checking":
      return (
        <span className="flex items-center gap-1.5 text-fg-3">
          <CircleNotch size={12} weight="bold" aria-hidden="true" className="animate-spin" />
          Checking…
        </span>
      );
    case "available":
      return (
        <span className="flex items-center gap-1.5 text-fg-2">
          <Check size={12} weight="bold" aria-hidden="true" />
          Available
        </span>
      );
    case "taken":
      return <ErrorLine>That username is taken.</ErrorLine>;
    case "reserved":
      return <ErrorLine>That username is reserved. Pick another one.</ErrorLine>;
    case "invalid":
      return <ErrorLine>{a.message}</ErrorLine>;
    case "error":
      return <ErrorLine>Couldn't check availability. Try again.</ErrorLine>;
  }
}

function ErrorLine({ children }: { children: string }) {
  return (
    <span className="flex items-start gap-1.5 text-danger">
      <WarningCircle size={12} weight="bold" aria-hidden="true" className="mt-0.5 shrink-0" />
      {children}
    </span>
  );
}
