import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle, Copy, DownloadSimple, ShieldCheck } from "@phosphor-icons/react";
import {
  confirmTotp,
  postLogout,
  regenerateRecoveryCodes,
  sessionKey,
  startTotpSetup,
} from "../api/auth";
import type { SessionInfo } from "../api/auth";
import { ApiError } from "../api/client";
import { useSignedOut } from "../auth/useSignedOut";
import { useCountdown } from "../auth/useCountdown";
import { Button, Field, Notice } from "../components/ui";
import { ConfirmButton, ErrorNotice } from "./bits";
import { QrCode } from "./QrCode";

interface Props {
  session: SessionInfo;
  /** Tells the dialog that unsaved recovery codes are on screen (blocks closing). */
  onCodesPending: (pending: boolean) => void;
}

/** There is no re-auth endpoint yet: logging out and in again is the way to get a fresh login time. */
function ReauthNotice() {
  const signedOut = useSignedOut();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <Notice tone="info" className="mb-4">
      <p className="m-0">
        This change needs a recent login (within the last 15 minutes). Log in again to continue.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <Button
          variant="secondary"
          busy={busy}
          onClick={async () => {
            setBusy(true);
            setFailed(false);
            try {
              await postLogout();
              signedOut();
            } catch {
              setFailed(true);
              setBusy(false);
            }
          }}
        >
          Log in again
        </Button>
        {failed && <span className="text-danger">Couldn&apos;t reach the server.</span>}
      </div>
    </Notice>
  );
}

function groupSecret(secret: string): string {
  return secret.replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim();
}

function TwoFactor({ session }: { session: SessionInfo }) {
  const queryClient = useQueryClient();
  const [setup, setSetup] = useState<{ otpauthUri: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reauth, setReauth] = useState(false);
  const [justEnabled, setJustEnabled] = useState(false);
  const { remaining, start } = useCountdown();
  const codeRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const needsReauth = reauth || !session.session.recentAuth;

  useEffect(() => {
    if (setup) codeRef.current?.focus();
  }, [setup]);

  async function begin() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      setSetup(await startTotpSetup());
      setCode("");
    } catch (e) {
      if (e instanceof ApiError && e.code === "reauth_required") setReauth(true);
      else setError(e);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function confirm() {
    if (inFlight.current || remaining > 0) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await confirmTotp(code);
      setSetup(null);
      setCode("");
      setJustEnabled(true);
      await queryClient.invalidateQueries({ queryKey: sessionKey });
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) start(e.retryAfter ?? 60);
      setError(e);
      setCode("");
      codeRef.current?.focus();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const invalidCode = error instanceof ApiError && error.code === "invalid_code";

  return (
    <section aria-labelledby="sec-2fa" className="border-b border-line pb-6">
      <h3 id="sec-2fa" className="m-0 mb-1 text-[1.0625rem] font-semibold tracking-[-0.015em] text-fg">
        Two-factor authentication
      </h3>
      <p className="m-0 mb-3 max-w-[60ch] text-xs text-fg-3">
        A time-based code from an authenticator app, asked at every login after your password.
      </p>

      {session.totpEnabled ? (
        <>
          <p className="m-0 flex items-center gap-2 text-sm text-sec-e2e">
            <CheckCircle size={16} weight="bold" aria-hidden="true" />
            <span>Two-factor authentication is on</span>
          </p>
          <p className="m-0 mt-1 text-xs text-fg-3">Turning it off is not available yet.</p>
          {justEnabled && (
            <Notice tone="info" className="mt-3">
              Next step: generate recovery codes below, in case you lose your authenticator.
            </Notice>
          )}
        </>
      ) : (
        <>
          {needsReauth && <ReauthNotice />}
          {!setup ? (
            <>
              <p className="m-0 mb-3 flex items-center gap-2 text-sm text-fg-2">
                <ShieldCheck size={16} aria-hidden="true" />
                Not set up
              </p>
              {error !== null && <div className="mb-3"><ErrorNotice error={error} /></div>}
              <Button variant="primary" busy={busy} disabled={needsReauth} onClick={() => void begin()}>
                Set up authenticator app
              </Button>
            </>
          ) : (
            <div className="flex flex-col gap-4 sm:flex-row">
              <QrCode text={setup.otpauthUri} label="QR code to add this account to an authenticator app" />
              <div className="flex min-w-0 flex-1 flex-col gap-3">
                <ol className="m-0 list-decimal space-y-1 pl-4 text-xs text-fg-2">
                  <li>Scan the code with your authenticator app, or enter the key by hand.</li>
                  <li>Type the 6-digit code the app shows to finish.</li>
                </ol>
                <div>
                  <p className="m-0 mb-1 text-xs font-medium text-fg-2">Key for manual entry</p>
                  <code
                    data-testid="totp-secret"
                    className="block break-all rounded-[12px] border border-line bg-app px-2.5 py-1.5 font-mono text-sm tracking-wide text-fg"
                  >
                    {groupSecret(setup.secret)}
                  </code>
                </div>
                <form
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    void confirm();
                  }}
                  className="flex flex-col gap-3"
                >
                  <Field
                    ref={codeRef}
                    label="Code from your app"
                    name="totp-confirm"
                    inputMode="numeric"
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={12}
                    placeholder="000000"
                    value={code}
                    readOnly={busy}
                    invalid={error !== null}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    className="max-w-[10rem] font-mono tracking-[0.3em]"
                  />
                  {error !== null &&
                    (invalidCode ? (
                      <Notice>That code isn&apos;t valid. Codes change every 30 seconds; try the current one.</Notice>
                    ) : (
                      <ErrorNotice error={error} remaining={remaining} />
                    ))}
                  <div className="flex items-center gap-2">
                    <Button
                      type="submit"
                      variant="primary"
                      busy={busy}
                      disabled={code.length !== 6 || remaining > 0}
                    >
                      Turn on
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setSetup(null);
                        setError(null);
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function RecoveryCodes({ session, onCodesPending }: Props) {
  const [codes, setCodes] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reauth, setReauth] = useState(false);
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const inFlight = useRef(false);
  const needsReauth = reauth || !session.session.recentAuth;

  // Codes live only in this component's state: never in the query cache, never persisted.
  useEffect(() => () => onCodesPending(false), [onCodesPending]);

  async function generate() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await regenerateRecoveryCodes();
      setCodes(res.recoveryCodes);
      setSaved(false);
      setCopied(null);
      onCodesPending(true);
    } catch (e) {
      if (e instanceof ApiError && e.code === "reauth_required") setReauth(true);
      else setError(e);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function done() {
    setCodes(null);
    setSaved(false);
    onCodesPending(false);
  }

  const text = codes
    ? `Private Mail recovery codes for ${session.user.login}\nEach code works once. Keep this file somewhere safe and private.\n\n${codes.join("\n")}\n`
    : "";

  return (
    <section aria-labelledby="sec-recovery" className="pt-6">
      <h3 id="sec-recovery" className="m-0 mb-1 text-[1.0625rem] font-semibold tracking-[-0.015em] text-fg">
        Recovery codes
      </h3>
      <p className="m-0 mb-3 max-w-[60ch] text-xs text-fg-3">
        Single-use codes that replace the authenticator code if you lose your phone. Generating new codes
        invalidates every earlier one.
      </p>

      {!session.totpEnabled && !codes && (
        <p className="m-0 text-xs text-fg-3">Turn on two-factor authentication first.</p>
      )}

      {session.totpEnabled && needsReauth && !codes && <ReauthNotice />}

      {session.totpEnabled && !codes && (
        <>
          {error !== null && <div className="mb-3"><ErrorNotice error={error} /></div>}
          <ConfirmButton
            variant="secondary"
            label="Generate new codes"
            prompt="This replaces your current codes."
            confirmLabel="Generate"
            busy={busy}
            disabled={needsReauth || busy}
            onConfirm={() => void generate()}
          />
        </>
      )}

      {codes && (
        <div className="flex max-w-md flex-col gap-3">
          <Notice>
            <strong className="font-semibold">Save these codes now.</strong> They will not be shown again.
          </Notice>
          <ul
            aria-label="Recovery codes"
            className="m-0 grid list-none grid-cols-2 gap-x-6 gap-y-1.5 rounded-[12px] border border-line bg-app p-3 font-mono text-sm text-fg"
          >
            {codes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(codes.join("\n"));
                  setCopied("ok");
                } catch {
                  setCopied("failed");
                }
              }}
            >
              <Copy size={14} aria-hidden="true" />
              Copy
            </Button>
            <Button onClick={() => downloadText("recovery-codes.txt", text)}>
              <DownloadSimple size={14} aria-hidden="true" />
              Download .txt
            </Button>
            <span role="status" className="text-xs text-fg-3">
              {copied === "ok" && "Copied"}
              {copied === "failed" && "Copy failed: select the codes manually"}
            </span>
          </div>
          <label className="flex items-center gap-2 text-sm text-fg-2">
            <input
              type="checkbox"
              checked={saved}
              onChange={(e) => setSaved(e.target.checked)}
              className="size-4 accent-[var(--accent)]"
            />
            I have saved these codes
          </label>
          <div>
            <Button variant="primary" disabled={!saved} onClick={done}>
              Done
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

export function SecurityPanel(props: Props) {
  return (
    <div>
      <TwoFactor session={props.session} />
      <RecoveryCodes {...props} />
    </div>
  );
}
