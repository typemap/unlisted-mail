import { useCallback, useEffect, useRef, useState } from "react";
import { Eye, EyeSlash, Timer, WarningCircle } from "@phosphor-icons/react";
import { errorMessage, errorTitle, retryAfterSeconds, toAppError } from "../ipc/client";
import { humanDuration } from "../lib/format";

/**
 * Sign-in against the unlisted API, shared by onboarding and the account repair dialog.
 * Two stages: password, then (only when the engine answers `totp_required`) a 6-digit code or a recovery code.
 */
export type AuthStage = "password" | "totp";
type Note = { title: string; message: string };

const inputCls = "h-10 w-full rounded-[10px] border border-line-strong bg-surface px-3 text-sm text-fg outline-none transition-colors placeholder:text-fg-3 focus:border-accent disabled:opacity-60";

export interface UnlistedAuth {
  stage: AuthStage;
  password: string;
  setPassword: (v: string) => void;
  code: string;
  setCode: (v: string) => void;
  recovery: boolean;
  setRecovery: (v: boolean) => void;
  busy: boolean;
  error: Note | null;
  /** Seconds left of a `rate_limited` lockout; 0 when not limited. */
  waitSeconds: number;
  /** Whether the current stage has enough input to submit (ignores busy / lockout). */
  ready: boolean;
  submit: () => Promise<void>;
  /** Back from the code step to the password step. */
  back: () => void;
}

/** `run` performs the sign-in call with the password and, in the second stage, the cleaned code. It rejects with the engine's AppError. */
export function useUnlistedAuth(run: (password: string, totpCode: string | undefined) => Promise<void>): UnlistedAuth {
  const [stage, setStage] = useState<AuthStage>("password");
  const [password, setPassword] = useState("");
  const [code, setCodeRaw] = useState("");
  const [recovery, setRecoveryRaw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Note | null>(null);
  const [until, setUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (until === null) return;
    setNow(Date.now());
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= until) setUntil(null);
    }, 1000);
    return () => clearInterval(t);
  }, [until]);

  const waitSeconds = until === null ? 0 : Math.max(0, Math.ceil((until - now) / 1000));
  const cleaned = recovery ? code.trim() : code.replace(/\s+/g, "");
  const ready = stage === "password" ? password !== "" : recovery ? cleaned.length >= 6 : /^\d{6}$/.test(cleaned);

  const setCode = (v: string) => {
    setCodeRaw(recovery ? v : v.replace(/\D/g, "").slice(0, 6));
    setError(null);
  };
  const setRecovery = (v: boolean) => {
    setRecoveryRaw(v);
    setCodeRaw("");
    setError(null);
  };

  const submit = useCallback(async () => {
    if (busy || waitSeconds > 0 || !ready) return;
    setBusy(true);
    setError(null);
    try {
      await runRef.current(password, stage === "totp" ? cleaned : undefined);
      setPassword("");
      setCodeRaw("");
    } catch (e) {
      const ae = toAppError(e);
      if (ae.code === "totp_required" && stage === "password") {
        setStage("totp");
        setCodeRaw("");
      } else if (ae.code === "totp_invalid" || ae.code === "totp_required") {
        setCodeRaw("");
        setError({
          title: recovery ? "That recovery code was not accepted" : "That code was not accepted",
          message: recovery ? "Check the code and try again. Each recovery code works only once." : "Check the 6-digit code in your authenticator app. It changes every 30 seconds.",
        });
      } else if (ae.code === "rate_limited") {
        setUntil(Date.now() + (retryAfterSeconds(ae) ?? 60) * 1000);
        setError({ title: "Too many attempts", message: "For your protection, sign-in is paused for a while." });
      } else if (ae.code === "auth_failed") {
        setStage("password");
        setCodeRaw("");
        setError({ title: errorTitle(ae), message: ae.message || "The address or password is not right." });
      } else {
        setError({ title: errorTitle(e), message: errorMessage(e) });
      }
    } finally {
      setBusy(false);
    }
  }, [busy, waitSeconds, ready, password, stage, cleaned, recovery]);

  const back = () => {
    setStage("password");
    setCodeRaw("");
    setRecoveryRaw(false);
    setError(null);
  };

  const changePassword = (v: string) => {
    setPassword(v);
    setError(null);
  };

  return { stage, password, setPassword: changePassword, code, setCode, recovery, setRecovery, busy, error, waitSeconds, ready, submit, back };
}

/** The password or code field(s) plus the error / lockout notes. Rendered inside the caller's <form>. */
export function UnlistedFields({ auth, idPrefix, autoFocusPassword = true, passwordLabel = "Your unlisted password" }: { auth: UnlistedAuth; idPrefix: string; autoFocusPassword?: boolean; passwordLabel?: string }) {
  const [show, setShow] = useState(false);
  const pwRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const { stage } = auth;
  const first = useRef(true);

  useEffect(() => {
    // Move focus with the stage; skip the very first render so the caller keeps control of initial focus.
    if (first.current) {
      first.current = false;
      if (stage === "password" && autoFocusPassword) pwRef.current?.focus();
      return;
    }
    (stage === "totp" ? codeRef : pwRef).current?.focus();
  }, [stage, autoFocusPassword]);
  useEffect(() => {
    if (!auth.busy && auth.error && stage === "totp") codeRef.current?.focus();
  }, [auth.busy, auth.error, stage]);

  const limited = auth.waitSeconds > 0;
  const errId = `${idPrefix}-err`;

  return (
    <div className="space-y-4">
      {stage === "password" ? (
        <div>
          <label htmlFor={`${idPrefix}-pw`} className="mb-1.5 block text-xs font-medium text-fg-2">
            {passwordLabel}
          </label>
          <div className="relative">
            <input
              ref={pwRef}
              id={`${idPrefix}-pw`}
              type={show ? "text" : "password"}
              value={auth.password}
              onChange={(e) => auth.setPassword(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!auth.error}
              aria-describedby={auth.error ? errId : undefined}
              data-autofocus=""
              className={`${inputCls} pr-10`}
            />
            <button
              type="button"
              onClick={() => setShow(!show)}
              aria-label={show ? "Hide password" : "Show password"}
              aria-pressed={show}
              className="absolute right-1.5 top-1.5 grid h-7 w-7 place-items-center rounded-[8px] text-fg-3 hover:bg-hover hover:text-fg"
            >
              {show ? <EyeSlash size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
            </button>
          </div>
        </div>
      ) : (
        <div>
          <p id={`${idPrefix}-totp-help`} className="mb-3 text-sm leading-relaxed text-fg-2">
            {auth.recovery ? "Enter one of your recovery codes. Each one can be used once." : "Enter the 6-digit code from your authenticator app."}
          </p>
          <label htmlFor={`${idPrefix}-code`} className="mb-1.5 block text-xs font-medium text-fg-2">
            {auth.recovery ? "Recovery code" : "Verification code"}
          </label>
          <input
            ref={codeRef}
            id={`${idPrefix}-code`}
            value={auth.code}
            onChange={(e) => auth.setCode(e.target.value)}
            inputMode={auth.recovery ? "text" : "numeric"}
            autoComplete="one-time-code"
            spellCheck={false}
            maxLength={auth.recovery ? 64 : 6}
            placeholder={auth.recovery ? "" : "000000"}
            aria-invalid={!!auth.error}
            aria-describedby={auth.error ? `${idPrefix}-totp-help ${errId}` : `${idPrefix}-totp-help`}
            data-autofocus=""
            className={`${inputCls} font-mono tracking-[0.18em]`}
          />
          <div className="mt-2 flex items-center justify-between">
            <button type="button" onClick={() => auth.setRecovery(!auth.recovery)} className="rounded-[8px] py-1 text-[13px] font-medium text-accent hover:underline">
              {auth.recovery ? "Use an authenticator code" : "Use a recovery code"}
            </button>
            <button type="button" onClick={auth.back} className="rounded-[8px] py-1 text-[13px] text-fg-3 hover:text-fg">
              Back
            </button>
          </div>
        </div>
      )}

      {auth.error ? (
        <div id={errId} role="alert" className="flex gap-2.5 rounded-[10px] border border-danger/30 bg-danger/10 px-3 py-2.5 text-[13px]">
          <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
          <p className="min-w-0 text-fg">
            <strong className="font-semibold">{auth.error.title}.</strong> <span className="text-fg-2">{auth.error.message}</span>
          </p>
        </div>
      ) : null}
      {limited ? (
        // Deliberately not a live region: it ticks every second; the alert above announces the lockout once.
        <p data-testid="rate-limit" className="flex items-center gap-2 rounded-[10px] border border-line-strong bg-raised px-3 py-2.5 text-[13px] text-fg-2">
          <Timer size={16} aria-hidden="true" className="shrink-0 text-accent" />
          <span>
            You can try again in <strong className="font-semibold text-fg">{humanDuration(auth.waitSeconds)}</strong>.
          </span>
        </p>
      ) : null}
    </div>
  );
}
