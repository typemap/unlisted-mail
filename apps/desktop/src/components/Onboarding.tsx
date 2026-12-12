import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, ArrowSquareOut, CaretDown, CheckCircle, Eye, EyeSlash, Info, LockKey, ShieldCheck, WarningCircle, X } from "@phosphor-icons/react";
import { useMail } from "../state/mail";
import { errorMessage, errorTitle, ipc, toAppError } from "../ipc/client";
import type { Account, DiscoveredConfig, OAuthProvider, ServerConfig } from "../ipc/types";
import { isValidEmail } from "../lib/address";
import { openExternal } from "../lib/files";
import { helpFor, providerKey } from "../lib/providers";
import { Button, IconButton, Spinner } from "./ui";
import { Mark } from "./Brand";
import { OAUTH_NAME, OAuthButton, ProviderMark } from "./OAuthButton";
import { UnlistedFields, useUnlistedAuth } from "./UnlistedAuth";

const REGISTER_URL = "https://unlistd.xyz/register";

function RegisterLink() {
  return (
    <p className="text-[13px] text-fg-3">
      No account yet?{" "}
      <button type="button" onClick={() => void openExternal(REGISTER_URL)} className="inline-flex items-center gap-1 font-medium text-accent hover:underline">
        Create one at unlistd.xyz/register <ArrowSquareOut size={12} aria-hidden="true" />
      </button>
    </p>
  );
}

type Step = "email" | "review" | "sync";

const SOURCE_LABEL: Record<DiscoveredConfig["source"], string> = {
  preset: "Known provider",
  autoconfig: "Found via the domain's autoconfig",
  ispdb: "Found in the Mozilla ISPDB",
  guess: "Best guess",
};

function Field({ id, label, children, hint }: { id: string; label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-xs font-medium text-fg-2">
        {label}
      </label>
      {children}
      {hint ? <p className="mt-1 text-xs text-fg-3">{hint}</p> : null}
    </div>
  );
}

const inputCls = "h-10 w-full rounded-[10px] border border-line-strong bg-surface px-3 text-sm text-fg outline-none transition-colors placeholder:text-fg-3 focus:border-accent";

function Aside() {
  const items = [
    { icon: LockKey, title: "Passwords stay in Windows", body: "Stored in Windows Credential Manager. Never in files, never shown again after setup." },
    { icon: ShieldCheck, title: "Encrypted on this PC", body: "Your mail is kept in a local database encrypted at rest. Offline reading just works." },
    { icon: Info, title: "No telemetry, no tracking", body: "The app only talks to your mail servers. Remote images in messages stay blocked until you allow them." },
  ];
  return (
    <aside className="auth-aside relative hidden min-h-0 flex-col justify-center overflow-hidden p-12 lg:flex" aria-label="About your data">
      <div className="ambient-static" />
      <h2 className="max-w-md text-[2rem] font-semibold leading-[1.12] tracking-[-0.02em]">
        Mail that is <span className="text-[hsl(158_62%_68%)]">yours</span>, on your machine.
      </h2>
      <p className="mt-3 max-w-md text-[0.9375rem] leading-relaxed text-[var(--aside-muted)]">One client for every account. Works with any IMAP provider, and with unlisted addresses on any unlisted domain.</p>
      <ul className="mt-9 max-w-md space-y-5">
        {items.map(({ icon: Ic, title, body }) => (
          <li key={title} className="flex gap-3.5">
            <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-[10px] border border-white/10 bg-white/[0.04] text-[hsl(158_62%_68%)]">
              <Ic size={16} aria-hidden="true" />
            </span>
            <div>
              <h3 className="text-sm font-semibold">{title}</h3>
              <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--aside-muted)]">{body}</p>
            </div>
          </li>
        ))}
      </ul>
    </aside>
  );
}

export function Onboarding({ closable }: { closable: boolean }) {
  const m = useMail();
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [discovering, setDiscovering] = useState(false);
  const [found, setFound] = useState<DiscoveredConfig | null>(null);
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [test, setTest] = useState<"idle" | "testing" | "ok">("idle");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<{ title: string; message: string } | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [waiting, setWaiting] = useState<{ provider: OAuthProvider; email: string | null } | null>(null);
  const [usePassword, setUsePassword] = useState(false);
  const [oauthNote, setOauthNote] = useState<string | null>(null);
  const attempt = useRef(0);
  const emailRef = useRef<HTMLInputElement>(null);
  const pwRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const trimmed = email.trim();
  const help = helpFor(trimmed);
  const oauthPanel = step === "review" && found?.accountType !== "unlisted" && !!found?.oauth && !usePassword;

  useEffect(() => {
    emailRef.current?.focus();
  }, []);
  useEffect(() => {
    if (step === "review" && !oauthPanel) pwRef.current?.focus();
  }, [step, oauthPanel]);
  useEffect(() => {
    if (waiting) cancelRef.current?.focus();
  }, [waiting]);

  /** Opens the provider's page in the system browser and waits. `hint` only pre-fills the provider's account chooser. */
  const startOAuth = async (provider: OAuthProvider, hint?: string) => {
    const id = ++attempt.current;
    setError(null);
    setWaiting({ provider, email: hint ?? null });
    try {
      const a = await ipc.addOauthAccount({ provider, ...(hint ? { loginHint: hint } : {}) });
      if (id !== attempt.current) return;
      setAccount(a);
      await Promise.all([m.refreshAccounts(), m.refreshFolders()]);
      setWaiting(null);
      setStep("sync");
    } catch (err) {
      if (id !== attempt.current) return; // cancelled, or superseded by "Open the browser again"
      setWaiting(null);
      const code = toAppError(err).code;
      const name = OAUTH_NAME[provider];
      if (code === "oauth_cancelled") return;
      if (code === "oauth_denied") {
        setError({ title: errorTitle(err), message: `Allow access to your mail on the ${name} page to add this account. You can try again whenever you like.` });
      } else if (code === "oauth_unavailable") {
        if (found && found.accountType !== "unlisted") {
          setOauthNote(`Signing in with ${name} is not available in this build, so this account uses a password.`);
          setUsePassword(true);
        } else {
          setError({ title: errorTitle(err), message: `${name} sign-in is not available in this build. Enter your email address and continue to add the account with a password.` });
        }
      } else {
        setError({ title: errorTitle(err), message: errorMessage(err) });
      }
    }
  };
  const cancelOAuth = () => {
    attempt.current++;
    setWaiting(null);
    void ipc.cancelOauth().catch(() => undefined);
  };
  /** The address is only a hint for the provider's account chooser, so it is sent only when it belongs to that provider. */
  const hintFor = (p: OAuthProvider) => (isValidEmail(trimmed) && providerKey(trimmed) === (p === "google" ? "gmail" : "outlook") ? trimmed : undefined);

  const discover = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidEmail(trimmed)) {
      setError({ title: "Check the details", message: "Enter a full email address, like name@example.com." });
      return;
    }
    setError(null);
    setDiscovering(true);
    try {
      const d = await ipc.discoverConfig({ email: trimmed });
      setFound(d);
      setUsePassword(false);
      setOauthNote(null);
      setConfig(d.config);
      setName((n) => n || (trimmed.split("@")[0] ?? "").replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()));
      setTest("idle");
      setStep("review");
    } catch (err) {
      setError({ title: errorTitle(err), message: errorMessage(err) });
    } finally {
      setDiscovering(false);
    }
  };

  const patch = (p: Partial<ServerConfig>) => {
    setConfig((c) => (c ? { ...c, ...p } : c));
    setTest("idle");
    setError(null);
  };

  const runTest = async () => {
    if (!config) return;
    setError(null);
    setTest("testing");
    try {
      await ipc.testConnection({ email: trimmed, password, config });
      setTest("ok");
    } catch (err) {
      setTest("idle");
      setError({ title: errorTitle(err), message: errorMessage(err) });
    }
  };

  const add = async () => {
    if (!config) return;
    setError(null);
    setAdding(true);
    try {
      const a = await ipc.addAccount({ email: trimmed, displayName: name.trim() || trimmed, password, config });
      setPassword(""); // never keep the secret in UI state after it has been handed to the engine
      setAccount(a);
      await Promise.all([m.refreshAccounts(), m.refreshFolders()]);
      setStep("sync");
    } catch (err) {
      setError({ title: errorTitle(err), message: errorMessage(err) });
    } finally {
      setAdding(false);
    }
  };

  const auth = useUnlistedAuth(async (pw, totp) => {
    const a = await ipc.addUnlistedAccount({ email: trimmed, password: pw, totpCode: totp });
    setAccount(a);
    await Promise.all([m.refreshAccounts(), m.refreshFolders()]);
    setStep("sync");
  });

  const live = account ? m.accounts.find((a) => a.id === account.id) : undefined;
  const prog = account ? m.progress[account.id] : undefined;
  const [lastProg, setLastProg] = useState<{ done: number; total: number; folder: string } | null>(null);
  useEffect(() => {
    if (prog) setLastProg({ done: prog.done, total: prog.total, folder: m.folderById(prog.folderId)?.name ?? "mail" });
  }, [prog, m]);
  const synced = !!live && live.status === "ok";
  const failed = !!live && (live.status === "auth_error" || live.status === "error");

  const finish = () => {
    m.setView({ kind: "mailbox", mailbox: { kind: "unified", role: "inbox" } });
    m.setOverlay(null);
  };

  return (
    <div className="absolute inset-0 z-40 grid bg-app lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]" role="region" aria-label="Add account">
      <div className="relative flex min-h-0 flex-col overflow-y-auto">
        {closable && step !== "sync" ? (
          <div className="absolute right-3 top-3 z-10">
            <IconButton icon={X} label="Close" onClick={() => m.setOverlay(null)} />
          </div>
        ) : null}
        <div className="m-auto w-full max-w-[440px] px-8 py-10">
          <div className="mb-8 flex items-center gap-2.5 text-fg-2">
            <Mark size={18} />
            <span className="font-mono text-[11px] uppercase tracking-[0.08em]">{step === "email" ? "Step 1 of 3" : step === "review" ? "Step 2 of 3" : "Step 3 of 3"}</span>
          </div>

          <AnimatePresence mode="wait" initial={false}>
            {step === "email" && !waiting ? (
              <motion.form key="email" onSubmit={(e) => void discover(e)} initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }} noValidate>
                <h1 className="text-[1.75rem] font-semibold leading-tight tracking-[-0.02em]">{m.accounts.length === 0 ? "Welcome. Add your first account." : "Add an account"}</h1>
                <p className="mt-2 text-sm leading-relaxed text-fg-2">Enter your email address. We will find the right server settings for it.</p>
                <div className="mt-7 space-y-4">
                  <Field id="ob-email" label="Email address">
                    <input
                      ref={emailRef}
                      id="ob-email"
                      type="email"
                      inputMode="email"
                      autoComplete="off"
                      spellCheck={false}
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        setError(null);
                      }}
                      placeholder="you@example.com"
                      aria-invalid={!!error}
                      aria-describedby={error ? "ob-err" : "ob-disclose"}
                      className={inputCls}
                    />
                  </Field>
                  {error ? <ErrorNote id="ob-err" e={error} /> : null}
                  <Button type="submit" variant="primary" busy={discovering} disabled={!trimmed} className="w-full !h-10">
                    {discovering ? "Looking up settings…" : "Continue"}
                  </Button>
                </div>
                <div className="mt-5 space-y-2.5" role="group" aria-label="Or sign in with a provider">
                  <div className="flex items-center gap-3 text-xs text-fg-3" aria-hidden="true">
                    <span className="h-px flex-1 bg-line" />
                    or
                    <span className="h-px flex-1 bg-line" />
                  </div>
                  <OAuthButton provider="google" disabled={discovering} onClick={() => void startOAuth("google", hintFor("google"))} />
                  <OAuthButton provider="microsoft" disabled={discovering} onClick={() => void startOAuth("microsoft", hintFor("microsoft"))} />
                </div>
                <p id="ob-disclose" className="mt-5 text-xs leading-relaxed text-fg-3">
                  To find the settings, the app checks its built-in provider list first. For other domains it looks up <span className="font-mono">autoconfig.{"{domain}"}</span> and the Mozilla ISPDB. Only the domain part of your address is sent. Your password is never sent anywhere except your own mail servers.
                </p>
                <div className="mt-4">
                  <RegisterLink />
                </div>
              </motion.form>
            ) : null}

            {waiting ? (
              <motion.div key="waiting" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }}>
                <div className="flex items-center gap-3">
                  <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[12px] border border-line-strong bg-raised">
                    <ProviderMark provider={waiting.provider} size={22} />
                  </span>
                  <div className="min-w-0">
                    <h1 className="text-[1.5rem] font-semibold leading-tight tracking-[-0.02em]">Finish signing in in your browser…</h1>
                  </div>
                </div>
                <div className="mt-6 rounded-[12px] border border-line bg-surface p-4" role="status" aria-live="polite">
                  <p className="flex items-center gap-2.5 text-sm text-fg">
                    <Spinner size={16} className="shrink-0 text-accent" />
                    <span>
                      Waiting for {OAUTH_NAME[waiting.provider]}
                      {waiting.email ? (
                        <>
                          {" "}
                          for <span className="selectable font-mono text-[13px]">{waiting.email}</span>
                        </>
                      ) : null}
                      .
                    </span>
                  </p>
                  <p className="mt-2 text-[13px] leading-relaxed text-fg-3">Sign in and allow access on the {OAUTH_NAME[waiting.provider]} page, then come back here. This wait ends after 5 minutes.</p>
                </div>
                <div className="mt-5 flex gap-2">
                  <Button ref={cancelRef} variant="outline" onClick={cancelOAuth} className="!h-10">
                    Cancel
                  </Button>
                  <Button variant="ghost" onClick={() => void startOAuth(waiting.provider, waiting.email ?? undefined)} className="!h-10">
                    Open the browser again
                  </Button>
                </div>
              </motion.div>
            ) : null}

            {oauthPanel && !waiting && found?.oauth ? (
              <motion.div key="oauth" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }}>
                <button type="button" onClick={() => { setStep("email"); setError(null); }} className="mb-4 -ml-1 inline-flex items-center gap-1.5 rounded-[8px] px-1 py-0.5 text-xs text-fg-3 hover:text-fg">
                  <ArrowLeft size={13} aria-hidden="true" /> Change email
                </button>
                <div className="flex items-center gap-3">
                  <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[12px] border border-line-strong bg-raised">
                    <ProviderMark provider={found.oauth} size={22} />
                  </span>
                  <div className="min-w-0">
                    <h1 className="text-[1.5rem] font-semibold leading-tight tracking-[-0.02em]">Connect your {OAUTH_NAME[found.oauth]} account</h1>
                    <p className="selectable truncate font-mono text-[13px] text-fg-2">{trimmed}</p>
                  </div>
                </div>
                <p className="mt-5 text-sm leading-relaxed text-fg-2">
                  You sign in on {OAUTH_NAME[found.oauth]}'s own page in your browser. This app never sees your password, and you can take access away at any time in your {OAUTH_NAME[found.oauth]} account.
                </p>
                <div className="mt-5 space-y-4">
                  {error ? <ErrorNote id="ob-err3" e={error} /> : null}
                  <OAuthButton provider={found.oauth} onClick={() => void startOAuth(found.oauth as OAuthProvider, trimmed)} />
                </div>
                <p className="mt-5 text-xs text-fg-3">
                  Advanced:{" "}
                  <button type="button" onClick={() => { setUsePassword(true); setError(null); }} className="rounded-[4px] font-medium text-fg-2 underline decoration-line-strong underline-offset-2 hover:text-fg">
                    Use a password instead
                  </button>
                </p>
              </motion.div>
            ) : null}

            {step === "review" && !waiting && found?.accountType === "unlisted" ? (
              <motion.form
                key="unlisted"
                onSubmit={(e) => {
                  e.preventDefault();
                  void auth.submit();
                }}
                initial={{ opacity: 0, x: 12 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -12 }}
                transition={{ duration: 0.18 }}
                noValidate
              >
                {auth.stage === "password" ? (
                  <button type="button" onClick={() => { setStep("email"); setError(null); }} className="mb-4 -ml-1 inline-flex items-center gap-1.5 rounded-[8px] px-1 py-0.5 text-xs text-fg-3 hover:text-fg">
                    <ArrowLeft size={13} aria-hidden="true" /> Change email
                  </button>
                ) : null}
                <div className="flex items-center gap-3">
                  <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[12px] border border-line-strong bg-raised text-accent">
                    <Mark size={22} />
                  </span>
                  <div className="min-w-0">
                    <h1 className="text-[1.5rem] font-semibold leading-tight tracking-[-0.02em]">{auth.stage === "password" ? "Sign in to unlisted" : "Two-step verification"}</h1>
                    <p className="selectable truncate font-mono text-[13px] text-fg-2">{trimmed}</p>
                  </div>
                </div>
                <div className="mt-6">
                  <UnlistedFields auth={auth} idPrefix="ob" />
                </div>
                <Button type="submit" variant="primary" busy={auth.busy} disabled={!auth.ready || auth.waitSeconds > 0} className="mt-5 w-full !h-10">
                  {auth.busy ? "Signing in…" : auth.stage === "password" ? "Sign in" : "Verify and sign in"}
                </Button>
                {auth.stage === "password" ? (
                  <div className="mt-5 space-y-2">
                    <p className="text-xs leading-relaxed text-fg-3">Your password goes only to unlistd.xyz over an encrypted connection. This app keeps a sign-in session in Windows Credential Manager, not your password.</p>
                    <RegisterLink />
                  </div>
                ) : null}
              </motion.form>
            ) : null}

            {step === "review" && !waiting && !oauthPanel && config && found && found.accountType !== "unlisted" ? (
              <motion.div key="review" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }}>
                <button type="button" onClick={() => { setStep("email"); setError(null); }} className="mb-4 -ml-1 inline-flex items-center gap-1.5 rounded-[8px] px-1 py-0.5 text-xs text-fg-3 hover:text-fg">
                  <ArrowLeft size={13} aria-hidden="true" /> Change email
                </button>
                <h1 className="text-[1.5rem] font-semibold leading-tight tracking-[-0.02em]">Check and connect</h1>
                <p className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-fg-2">
                  <span className="selectable font-mono text-[13px] text-fg">{trimmed}</span>
                  <span className="pill">{SOURCE_LABEL[found.source]}</span>
                </p>

                {found.note || help || oauthNote ? (
                  <div role="note" className="mt-5 flex gap-3 rounded-[12px] border border-line-strong bg-raised p-3.5">
                    <Info size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-accent" />
                    <div className="min-w-0 text-[13px] leading-relaxed text-fg-2">
                      {oauthNote ? <p className="mb-1.5 text-fg">{oauthNote}</p> : null}
                      <p>{found.note ?? `${help?.name} needs an app password.`}</p>
                      {found.oauth && !oauthNote ? (
                        <button type="button" onClick={() => { setUsePassword(false); setError(null); }} className="mt-1.5 block font-medium text-accent hover:underline">
                          Sign in with {OAUTH_NAME[found.oauth]} instead
                        </button>
                      ) : null}
                      {help ? (
                        <button type="button" onClick={() => void openExternal(help.url)} className="mt-1.5 inline-flex items-center gap-1.5 font-medium text-accent hover:underline">
                          {help.label} <ArrowSquareOut size={13} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                <form
                  className="mt-5 space-y-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!password || !config.imapHost || !config.smtpHost) return;
                    void (test === "ok" ? add() : runTest());
                  }}
                >
                  <Field id="ob-name" label="Your name" hint="Shown as the sender of messages you send.">
                    <input id="ob-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" className={inputCls} />
                  </Field>
                  <Field id="ob-pw" label={help ? "App password" : "Password"}>
                    <div className="relative">
                      <input
                        ref={pwRef}
                        id="ob-pw"
                        type={showPw ? "text" : "password"}
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          setTest("idle");
                          setError(null);
                        }}
                        autoComplete="off"
                        spellCheck={false}
                        aria-describedby={error ? "ob-err2" : undefined}
                        aria-invalid={!!error}
                        className={`${inputCls} pr-10`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowPw(!showPw)}
                        aria-label={showPw ? "Hide password" : "Show password"}
                        aria-pressed={showPw}
                        className="absolute right-1.5 top-1.5 grid h-7 w-7 place-items-center rounded-[8px] text-fg-3 hover:bg-hover hover:text-fg"
                      >
                        {showPw ? <EyeSlash size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                      </button>
                    </div>
                  </Field>

                  <div>
                    <button type="button" onClick={() => setAdvanced(!advanced)} aria-expanded={advanced} aria-controls="ob-adv" className="inline-flex items-center gap-1.5 rounded-[8px] py-1 text-[13px] text-fg-2 hover:text-fg">
                      <CaretDown size={12} aria-hidden="true" className={`transition-transform duration-150 ${advanced ? "" : "-rotate-90"}`} />
                      Advanced: server settings
                    </button>
                    {advanced ? (
                      <div id="ob-adv" className="mt-3 grid grid-cols-[1fr_84px_96px] gap-x-2 gap-y-3 rounded-[12px] border border-line bg-surface p-3.5">
                        <Field id="imap-host" label="IMAP server">
                          <input id="imap-host" value={config.imapHost} onChange={(e) => patch({ imapHost: e.target.value.trim() })} className={`${inputCls} !h-9 font-mono !text-[12px]`} spellCheck={false} />
                        </Field>
                        <Field id="imap-port" label="Port">
                          <input id="imap-port" inputMode="numeric" value={config.imapPort || ""} onChange={(e) => patch({ imapPort: Number(e.target.value.replace(/\D/g, "")) })} className={`${inputCls} !h-9 font-mono !text-[12px]`} />
                        </Field>
                        <Field id="imap-sec" label="Security">
                          <select id="imap-sec" value={config.imapSecurity} onChange={(e) => patch({ imapSecurity: e.target.value as ServerConfig["imapSecurity"] })} className={`${inputCls} !h-9 !text-[12px]`}>
                            <option value="tls">TLS</option>
                            <option value="starttls">STARTTLS</option>
                          </select>
                        </Field>
                        <Field id="smtp-host" label="SMTP server">
                          <input id="smtp-host" value={config.smtpHost} onChange={(e) => patch({ smtpHost: e.target.value.trim() })} className={`${inputCls} !h-9 font-mono !text-[12px]`} spellCheck={false} />
                        </Field>
                        <Field id="smtp-port" label="Port">
                          <input id="smtp-port" inputMode="numeric" value={config.smtpPort || ""} onChange={(e) => patch({ smtpPort: Number(e.target.value.replace(/\D/g, "")) })} className={`${inputCls} !h-9 font-mono !text-[12px]`} />
                        </Field>
                        <Field id="smtp-sec" label="Security">
                          <select id="smtp-sec" value={config.smtpSecurity} onChange={(e) => patch({ smtpSecurity: e.target.value as ServerConfig["smtpSecurity"] })} className={`${inputCls} !h-9 !text-[12px]`}>
                            <option value="tls">TLS</option>
                            <option value="starttls">STARTTLS</option>
                          </select>
                        </Field>
                        <div className="col-span-3">
                          <Field id="srv-user" label="Username">
                            <input id="srv-user" value={config.username} onChange={(e) => patch({ username: e.target.value })} className={`${inputCls} !h-9 font-mono !text-[12px]`} spellCheck={false} />
                          </Field>
                        </div>
                        <p className="col-span-3 text-xs text-fg-3">Connections are always encrypted. Plain-text IMAP or SMTP is not offered.</p>
                      </div>
                    ) : null}
                  </div>

                  <div aria-live="polite">
                    {error ? <ErrorNote id="ob-err2" e={error} /> : null}
                    {test === "ok" ? (
                      <p className="flex items-center gap-2 rounded-[10px] border border-line-strong bg-accent-subtle/50 px-3 py-2.5 text-[13px] text-fg">
                        <CheckCircle size={16} weight="fill" aria-hidden="true" className="shrink-0 text-accent" />
                        Connected to <span className="font-mono text-xs">{config.imapHost}</span> and <span className="font-mono text-xs">{config.smtpHost}</span>.
                      </p>
                    ) : null}
                  </div>

                  {!config.imapHost || !config.smtpHost ? (
                    <p id="ob-nohost" role="status" className="text-[13px] leading-relaxed text-fg-2">
                      No server settings are available for this address, so it cannot connect yet. You can enter the IMAP and SMTP servers under Advanced if you know them.
                    </p>
                  ) : null}
                  <div className="flex gap-2">
                    {test === "ok" ? (
                      <Button type="submit" variant="primary" busy={adding} className="flex-1 !h-10">
                        {adding ? "Adding account…" : "Add account"}
                      </Button>
                    ) : (
                      <Button type="submit" variant="primary" busy={test === "testing"} disabled={!password || !config.imapHost || !config.smtpHost} className="flex-1 !h-10">
                        {test === "testing" ? "Testing connection…" : "Test connection"}
                      </Button>
                    )}
                  </div>
                </form>
              </motion.div>
            ) : null}

            {step === "sync" && account ? (
              <motion.div key="sync" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
                <h1 className="text-[1.5rem] font-semibold leading-tight tracking-[-0.02em]">{synced ? "You are all set" : failed ? "Could not finish syncing" : "Setting up your mailbox"}</h1>
                <p className="mt-1.5 flex items-center gap-2 text-sm text-fg-2">
                  <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full" style={{ background: account.color }} />
                  <span className="selectable font-mono text-[13px] text-fg">{account.email}</span>
                </p>
                <div className="mt-7 rounded-[12px] border border-line bg-surface p-4" role="status" aria-live="polite">
                  {synced ? (
                    <p className="flex items-center gap-2 text-sm text-fg">
                      <CheckCircle size={18} weight="fill" aria-hidden="true" className="text-accent" /> Headers are downloaded. Message bodies are fetched as you read.
                    </p>
                  ) : failed ? (
                    <p className="flex items-start gap-2 text-sm text-fg-2">
                      <WarningCircle size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" /> The account was added but the first sync failed. You can retry from Settings.
                    </p>
                  ) : (
                    <>
                      <div className="flex items-center justify-between text-sm">
                        <span className="flex items-center gap-2 text-fg">
                          <Spinner size={14} className="text-accent" /> Downloading headers
                        </span>
                        <span className="font-mono text-xs text-fg-3">{lastProg ? `${lastProg.folder} · ${lastProg.done}/${lastProg.total}` : "starting"}</span>
                      </div>
                      <div
                        role="progressbar"
                        aria-label="First sync"
                        aria-valuemin={0}
                        aria-valuemax={lastProg?.total ?? 100}
                        {...(lastProg ? { "aria-valuenow": lastProg.done } : {})}
                        className="relative mt-3 h-1.5 overflow-hidden rounded-full bg-active"
                      >
                        {lastProg && lastProg.total > 0 ? (
                          <span className="absolute inset-y-0 left-0 rounded-full bg-accent transition-[width] duration-300" style={{ width: `${Math.round((lastProg.done / lastProg.total) * 100)}%` }} />
                        ) : (
                          <span className="indeterminate absolute inset-y-0 left-0 w-2/5 rounded-full bg-accent" />
                        )}
                      </div>
                    </>
                  )}
                </div>
                <div className="mt-6 flex gap-2">
                  <Button variant="primary" onClick={finish} className="!h-10 flex-1">
                    {synced ? "Open inbox" : "Continue in the background"}
                  </Button>
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>
      </div>
      <Aside />
    </div>
  );
}

function ErrorNote({ id, e }: { id: string; e: { title: string; message: string } }) {
  return (
    <div id={id} role="alert" className="flex gap-2.5 rounded-[10px] border border-danger/30 bg-danger/10 px-3 py-2.5 text-[13px]">
      <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
      <p className="min-w-0 text-fg">
        <strong className="font-semibold">{e.title}.</strong> <span className="text-fg-2">{e.message}</span>
      </p>
    </div>
  );
}
