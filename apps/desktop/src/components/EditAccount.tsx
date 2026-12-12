import { useEffect, useRef, useState } from "react";
import { CaretDown, WarningCircle } from "@phosphor-icons/react";
import { useMail } from "../state/mail";
import { errorMessage, errorTitle, ipc, toAppError } from "../ipc/client";
import type { OAuthProvider, ServerConfig } from "../ipc/types";
import { OAUTH_NAME, OAuthButton } from "./OAuthButton";
import { helpFor } from "../lib/providers";
import { openExternal } from "../lib/files";
import { Button, CloseButton, Modal, Spinner } from "./ui";
import { UnlistedFields, useUnlistedAuth } from "./UnlistedAuth";

const inputCls = "h-10 w-full rounded-[10px] border border-line-strong bg-surface px-3 text-sm text-fg outline-none transition-colors placeholder:text-fg-3 focus:border-accent";

export function EditAccount({ accountId }: { accountId: string }) {
  const m = useMail();
  const account = m.accountById(accountId);
  const [name, setName] = useState(account?.displayName ?? "");
  const [password, setPassword] = useState("");
  const [servers, setServers] = useState(false);
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [loadingCfg, setLoadingCfg] = useState(false);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; message: string } | null>(null);
  const [waitingOauth, setWaitingOauth] = useState(false);
  const attempt = useRef(0);
  const close = () => m.editAccount(null);
  const unlisted = account?.provider === "unlisted";
  const nameChanged = !!account && name.trim() !== account.displayName && name.trim() !== "";

  // unlisted accounts re-sign in over the API (password, then a 2FA code when needed) instead of editing servers.
  const auth = useUnlistedAuth(async (pw, totp) => {
    if (!account) return;
    await ipc.updateAccount({ accountId, displayName: nameChanged ? name.trim() : undefined, password: pw, totpCode: totp });
    await Promise.all([m.refreshAccounts(), m.refreshFolders()]);
    m.toast(`Signed in as ${account.email}`);
    close();
  });

  // The engine does not expose stored server settings, so the editor starts from what discovery finds for the domain.
  useEffect(() => {
    if (!servers || config || !account) return;
    setLoadingCfg(true);
    ipc
      .discoverConfig({ email: account.email })
      .then((d) => setConfig(d.config))
      .catch((e: unknown) => setError({ title: errorTitle(e), message: errorMessage(e) }))
      .finally(() => setLoadingCfg(false));
  }, [servers, config, account]);

  if (!account) return null;
  const authIssue = account.status === "auth_error";
  const help = helpFor(account.email);
  const configEmpty = !!config && (!config.imapHost || !config.smtpHost);
  const sendConfig = servers && touched && config !== null;
  const dirty = nameChanged || password !== "" || sendConfig;
  const patch = (p: Partial<ServerConfig>) => {
    setConfig((c) => (c ? { ...c, ...p } : c));
    setTouched(true);
    setError(null);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (unlisted && (auth.stage === "totp" || auth.password !== "")) {
      await auth.submit();
      return;
    }
    if (unlisted ? !nameChanged : !dirty || configEmpty) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.updateAccount({
        accountId,
        displayName: nameChanged ? name.trim() : undefined,
        password: !unlisted && password !== "" ? password : undefined,
        config: !unlisted && sendConfig ? (config ?? undefined) : undefined,
      });
      setPassword("");
      await Promise.all([m.refreshAccounts(), m.refreshFolders()]);
      m.toast(`Updated ${account.email}`);
      close();
    } catch (err) {
      setError({ title: errorTitle(err), message: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  if (account.auth === "oauth") {
    const provider: OAuthProvider = account.provider === "outlook" ? "microsoft" : "google";
    const pname = OAUTH_NAME[provider];
    const reauth = async () => {
      const id = ++attempt.current;
      setError(null);
      setWaitingOauth(true);
      try {
        await ipc.reauthOauth({ accountId });
        if (id !== attempt.current) return;
        await Promise.all([m.refreshAccounts(), m.refreshFolders()]);
        m.toast(`Signed in as ${account.email}`);
        close();
      } catch (err) {
        if (id !== attempt.current) return;
        setWaitingOauth(false);
        const code = toAppError(err).code;
        if (code === "oauth_cancelled") return;
        setError(
          code === "oauth_denied"
            ? { title: errorTitle(err), message: `Allow access to your mail on the ${pname} page to reconnect. You can try again whenever you like.` }
            : { title: errorTitle(err), message: errorMessage(err) },
        );
      }
    };
    const cancelReauth = () => {
      attempt.current++;
      setWaitingOauth(false);
      void ipc.cancelOauth().catch(() => undefined);
    };
    const saveName = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!nameChanged) return;
      setBusy(true);
      setError(null);
      try {
        await ipc.updateAccount({ accountId, displayName: name.trim() });
        await m.refreshAccounts();
        m.toast(`Updated ${account.email}`);
        close();
      } catch (err) {
        setError({ title: errorTitle(err), message: errorMessage(err) });
      } finally {
        setBusy(false);
      }
    };
    return (
      <Modal title="Edit account" onClose={close} width={500} labelledBy="edit-title">
        <form onSubmit={(e) => void saveName(e)} noValidate>
          <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
            <div className="min-w-0">
              <h2 id="edit-title" className="text-lg font-semibold tracking-tight">
                {authIssue ? "Sign in again" : "Edit account"}
              </h2>
              <p className="selectable truncate font-mono text-xs text-fg-3">{account.email}</p>
            </div>
            <CloseButton onClick={close} />
          </header>
          <div className="space-y-4 px-5 py-5">
            {authIssue ? (
              <p role="note" className="flex gap-2.5 rounded-[10px] border border-danger/30 bg-danger/10 px-3 py-2.5 text-[13px] text-fg-2">
                <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
                <span>{pname} ended this sign-in, or access was removed. Sign in again to reconnect.</span>
              </p>
            ) : null}
            {waitingOauth ? (
              <div role="status" aria-live="polite" className="rounded-[12px] border border-line bg-surface p-4">
                <p className="flex items-center gap-2.5 text-sm text-fg">
                  <Spinner size={16} className="shrink-0 text-accent" /> Finish signing in in your browser…
                </p>
                <div className="mt-3 flex gap-2">
                  <Button variant="outline" size="sm" onClick={cancelReauth} data-autofocus="">
                    Cancel
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => void reauth()}>
                    Open the browser again
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div>
                  <label htmlFor="ea-name" className="mb-1.5 block text-xs font-medium text-fg-2">
                    Your name
                  </label>
                  <input id="ea-name" value={name} onChange={(e) => setName(e.target.value)} className={inputCls} autoComplete="off" />
                </div>
                <OAuthButton provider={provider} label={authIssue ? `Sign in again with ${pname}` : `Sign in with ${pname} again`} onClick={() => void reauth()} />
              </>
            )}
            {error ? (
              <p role="alert" className="flex gap-2.5 rounded-[10px] border border-danger/30 bg-danger/10 px-3 py-2.5 text-[13px]">
                <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
                <span className="text-fg">
                  <strong className="font-semibold">{error.title}.</strong> <span className="text-fg-2">{error.message}</span>
                </span>
              </p>
            ) : null}
            <p className="text-xs text-fg-3">This account signs in with {pname} in your browser. There is no password or server setting to edit.</p>
          </div>
          <footer className="flex justify-end gap-2 border-t border-line px-5 py-3.5">
            <Button variant="ghost" onClick={close}>
              Close
            </Button>
            <Button type="submit" variant="primary" busy={busy} disabled={!nameChanged || waitingOauth}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </footer>
        </form>
      </Modal>
    );
  }

  if (unlisted) {
    const totp = auth.stage === "totp";
    const signingIn = totp || auth.password !== "";
    const canSave = signingIn ? auth.ready && auth.waitSeconds === 0 : nameChanged;
    return (
      <Modal title="Edit account" onClose={close} width={500} labelledBy="edit-title">
        <form onSubmit={(e) => void save(e)} noValidate>
          <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
            <div className="min-w-0">
              <h2 id="edit-title" className="text-lg font-semibold tracking-tight">
                {totp ? "Two-step verification" : authIssue ? "Sign in again" : "Edit account"}
              </h2>
              <p className="selectable truncate font-mono text-xs text-fg-3">{account.email}</p>
            </div>
            <CloseButton onClick={close} />
          </header>
          <div className="space-y-4 px-5 py-5">
            {authIssue && !totp ? (
              <p role="note" className="flex gap-2.5 rounded-[10px] border border-danger/30 bg-danger/10 px-3 py-2.5 text-[13px] text-fg-2">
                <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
                <span>Your unlisted sign-in has ended. Enter your password to reconnect.</span>
              </p>
            ) : null}
            {!totp ? (
              <div>
                <label htmlFor="ea-name" className="mb-1.5 block text-xs font-medium text-fg-2">
                  Your name
                </label>
                <input id="ea-name" value={name} onChange={(e) => setName(e.target.value)} className={inputCls} autoComplete="off" />
              </div>
            ) : null}
            <UnlistedFields auth={auth} idPrefix="ea" autoFocusPassword={false} passwordLabel={authIssue ? "Your unlisted password" : "Your unlisted password (only to sign in again)"} />
            {error ? (
              <p role="alert" className="flex gap-2.5 rounded-[10px] border border-danger/30 bg-danger/10 px-3 py-2.5 text-[13px]">
                <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
                <span className="text-fg">
                  <strong className="font-semibold">{error.title}.</strong> <span className="text-fg-2">{error.message}</span>
                </span>
              </p>
            ) : null}
            <p className="text-xs text-fg-3">unlisted accounts sign in over the unlisted API. There are no server settings to edit.</p>
          </div>
          <footer className="flex justify-end gap-2 border-t border-line px-5 py-3.5">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" busy={busy || auth.busy} disabled={!canSave}>
              {busy || auth.busy ? "Signing in…" : totp ? "Verify and sign in" : signingIn || authIssue ? "Sign in" : "Save"}
            </Button>
          </footer>
        </form>
      </Modal>
    );
  }

  return (
    <Modal title="Edit account" onClose={close} width={500} labelledBy="edit-title">
      <form onSubmit={(e) => void save(e)}>
        <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <div className="min-w-0">
            <h2 id="edit-title" className="text-lg font-semibold tracking-tight">
              {authIssue ? "Update password" : "Edit account"}
            </h2>
            <p className="selectable truncate font-mono text-xs text-fg-3">{account.email}</p>
          </div>
          <CloseButton onClick={close} />
        </header>
        <div className="space-y-4 px-5 py-5">
          {authIssue ? (
            <p role="note" className="flex gap-2.5 rounded-[10px] border border-danger/30 bg-danger/10 px-3 py-2.5 text-[13px] text-fg-2">
              <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
              <span>
                The server rejected the saved password. Enter the current one to reconnect.
                {help ? (
                  <>
                    {" "}
                    <button type="button" onClick={() => void openExternal(help.url)} className="font-medium text-accent hover:underline">
                      {help.label}
                    </button>
                  </>
                ) : null}
              </span>
            </p>
          ) : null}
          <div>
            <label htmlFor="ea-name" className="mb-1.5 block text-xs font-medium text-fg-2">
              Your name
            </label>
            <input id="ea-name" value={name} onChange={(e) => setName(e.target.value)} className={inputCls} autoComplete="off" />
          </div>
          <div>
            <label htmlFor="ea-pw" className="mb-1.5 block text-xs font-medium text-fg-2">
              {help ? "New app password" : "New password"}
            </label>
            <input
              id="ea-pw"
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setError(null);
              }}
              placeholder="Leave empty to keep the current one"
              autoComplete="off"
              data-autofocus={authIssue ? "" : undefined}
              className={inputCls}
            />
          </div>
          <div>
            <button type="button" onClick={() => setServers(!servers)} aria-expanded={servers} className="inline-flex items-center gap-1.5 rounded-[8px] py-1 text-[13px] text-fg-2 hover:text-fg">
              <CaretDown size={12} aria-hidden="true" className={`transition-transform duration-150 ${servers ? "" : "-rotate-90"}`} />
              Server settings
            </button>
            {servers ? (
              <div className="mt-3 rounded-[12px] border border-line bg-surface p-3.5">
                {loadingCfg || !config ? (
                  <p className="flex items-center gap-2 text-xs text-fg-3">
                    <Spinner size={12} /> Looking up settings
                  </p>
                ) : (
                  <div className="grid grid-cols-[1fr_84px] gap-x-2 gap-y-3">
                    <p className="col-span-2 text-xs text-fg-3">Shown are the settings found for this domain. They replace the saved ones only if you change them.</p>
                    {(
                      [
                        ["IMAP server", "imapHost", "ea-imap"],
                        ["SMTP server", "smtpHost", "ea-smtp"],
                      ] as const
                    ).map(([label, key, id]) => (
                      <div key={id} className="col-span-2 grid grid-cols-subgrid">
                        <div>
                          <label htmlFor={id} className="mb-1.5 block text-xs font-medium text-fg-2">
                            {label}
                          </label>
                          <input id={id} value={config[key]} spellCheck={false} onChange={(e) => patch({ [key]: e.target.value.trim() })} className={`${inputCls} !h-9 font-mono !text-[12px]`} />
                        </div>
                        <div>
                          <label htmlFor={`${id}-port`} className="mb-1.5 block text-xs font-medium text-fg-2">
                            Port
                          </label>
                          <input
                            id={`${id}-port`}
                            inputMode="numeric"
                            value={(key === "imapHost" ? config.imapPort : config.smtpPort) || ""}
                            onChange={(e) => patch(key === "imapHost" ? { imapPort: Number(e.target.value.replace(/\D/g, "")) } : { smtpPort: Number(e.target.value.replace(/\D/g, "")) })}
                            className={`${inputCls} !h-9 font-mono !text-[12px]`}
                          />
                        </div>
                      </div>
                    ))}
                    <div className="col-span-2">
                      <label htmlFor="ea-user" className="mb-1.5 block text-xs font-medium text-fg-2">
                        Username
                      </label>
                      <input id="ea-user" value={config.username} onChange={(e) => patch({ username: e.target.value })} className={`${inputCls} !h-9 font-mono !text-[12px]`} spellCheck={false} />
                    </div>
                    {configEmpty ? <p className="col-span-2 text-xs text-danger">Both server names are required to change settings.</p> : null}
                  </div>
                )}
              </div>
            ) : null}
          </div>
          <div aria-live="polite">
            {error ? (
              <p role="alert" className="flex gap-2.5 rounded-[10px] border border-danger/30 bg-danger/10 px-3 py-2.5 text-[13px]">
                <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
                <span className="text-fg">
                  <strong className="font-semibold">{error.title}.</strong> <span className="text-fg-2">{error.message}</span>
                </span>
              </p>
            ) : null}
          </div>
          <p className="text-xs text-fg-3">When the password or server settings change, the connection is tested first and the account reconnects.</p>
        </div>
        <footer className="flex justify-end gap-2 border-t border-line px-5 py-3.5">
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!dirty || configEmpty}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
