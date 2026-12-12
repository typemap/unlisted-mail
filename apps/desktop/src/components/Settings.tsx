import { useState } from "react";
import { ArrowsClockwise, Keyboard, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { useMail } from "../state/mail";
import { errorMessage, ipc, usingMock } from "../ipc/client";
import type { Account } from "../ipc/types";
import { relativeSync } from "../lib/format";
import { setPrefs, usePrefs } from "../lib/prefs";
import { PROVIDER_LABEL } from "../lib/providers";
import { Button, CloseButton, ConfirmDialog, Modal, Switch } from "./ui";
import { oauthName } from "./OAuthButton";

const STATUS: Record<Account["status"], string> = {
  ok: "Connected",
  syncing: "Syncing",
  offline: "Offline",
  auth_error: "Sign-in needed",
  error: "Error",
};

function Row({ id, title, body, control }: { id: string; title: string; body: string; control: React.ReactNode }) {
  return (
    <div className="flex items-center gap-4 py-3.5">
      <div className="min-w-0 flex-1">
        <h3 id={id} className="text-sm font-medium text-fg">
          {title}
        </h3>
        <p className="mt-0.5 text-[13px] leading-relaxed text-fg-3">{body}</p>
      </div>
      {control}
    </div>
  );
}

export function Settings() {
  const m = useMail();
  const prefs = usePrefs();
  const [removing, setRemoving] = useState<Account | null>(null);
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    if (!removing) return;
    setBusy(true);
    try {
      await ipc.removeAccount({ accountId: removing.id });
      const gone = removing;
      await Promise.all([m.refreshAccounts(), m.refreshFolders()]);
      setRemoving(null);
      m.toast(`Removed ${gone.email}`);
      // If the open view belonged to the removed account, go back to the unified inbox.
      m.setView({ kind: "mailbox", mailbox: { kind: "unified", role: "inbox" } });
      const left = (await ipc.listAccounts()).length;
      if (left === 0) m.setOverlay("onboarding");
    } catch (e) {
      m.toast(`Could not remove the account: ${errorMessage(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal title="Settings" onClose={() => m.setOverlay(null)} width={640} labelledBy="settings-title">
        <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <h2 id="settings-title" className="text-lg font-semibold tracking-tight">
            Settings
          </h2>
          <CloseButton onClick={() => m.setOverlay(null)} />
        </header>
        <div className="space-y-7 px-5 py-5">
          <section aria-labelledby="set-accounts">
            <div className="mb-2 flex items-center justify-between">
              <h3 id="set-accounts" className="font-mono text-[11px] uppercase tracking-[0.08em] text-fg-3">
                Accounts
              </h3>
              <Button size="sm" icon={Plus} onClick={() => m.setOverlay("onboarding")}>
                Add account
              </Button>
            </div>
            {m.accounts.length === 0 ? (
              <p className="rounded-[12px] border border-line px-4 py-5 text-sm text-fg-3">No accounts connected.</p>
            ) : (
              <ul className="divide-y divide-line rounded-[12px] border border-line">
                {m.accounts.map((a) => (
                  <li key={a.id} className="flex items-center gap-3 px-4 py-3">
                    <span aria-hidden="true" className="h-3 w-3 shrink-0 rounded-full" style={{ background: a.color }} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-fg">{a.email}</p>
                      <p className="mt-0.5 truncate text-xs text-fg-3">
                        {a.displayName} · {a.provider === "unlisted" ? "Signed in via unlisted" : a.auth === "oauth" ? `Signed in with ${oauthName(a)}` : (PROVIDER_LABEL[a.provider] ?? a.provider)} · <span className={a.status === "auth_error" || a.status === "error" ? "text-danger" : ""}>{STATUS[a.status]}</span>
                        {a.lastSyncAt ? ` · synced ${relativeSync(a.lastSyncAt)}` : ""}
                      </p>
                    </div>
                    <Button size="sm" variant="ghost" icon={PencilSimple} onClick={() => m.editAccount(a.id)} aria-label={`Edit ${a.email}`}>
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" icon={ArrowsClockwise} onClick={() => m.sync(a.id)} aria-label={`Sync ${a.email} now`}>
                      Sync
                    </Button>
                    <Button size="sm" variant="ghost" icon={Trash} onClick={() => setRemoving(a)} aria-label={`Remove ${a.email}`}>
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="set-prefs">
            <h3 id="set-prefs" className="font-mono text-[11px] uppercase tracking-[0.08em] text-fg-3">
              Preferences
            </h3>
            <div className="mt-1 divide-y divide-line">
              <Row
                id="pref-remote"
                title="Load remote images automatically"
                body="Off by default. Remote images can tell the sender when and where you opened a message. You can always load them for a single message."
                control={<Switch label="Load remote images automatically" describedBy="pref-remote" checked={prefs.remoteImages} onChange={(v) => setPrefs({ remoteImages: v })} />}
              />
              <Row
                id="pref-notify"
                title="New mail notices"
                body="Show a notice in the app when new mail arrives."
                control={<Switch label="New mail notices" describedBy="pref-notify" checked={prefs.notifications} onChange={(v) => setPrefs({ notifications: v })} />}
              />
              <Row
                id="pref-theme"
                title="Appearance"
                body="Dark is the default."
                control={
                  <div role="radiogroup" aria-labelledby="pref-theme" className="flex rounded-full border border-line-strong p-0.5">
                    {(["dark", "light"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        role="radio"
                        aria-checked={prefs.theme === t}
                        onClick={() => setPrefs({ theme: t })}
                        className={`h-7 rounded-full px-3 text-xs font-medium capitalize ${prefs.theme === t ? "bg-active text-fg" : "text-fg-3 hover:text-fg"}`}
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                }
              />
            </div>
          </section>

          <section aria-labelledby="set-priv" className="rounded-[12px] border border-line bg-surface p-4">
            <h3 id="set-priv" className="text-sm font-medium">
              Privacy
            </h3>
            <ul className="mt-2 space-y-1.5 text-[13px] leading-relaxed text-fg-2">
              <li>No telemetry. Nothing is sent anywhere except to your mail servers.</li>
              <li>Passwords (and the unlisted sign-in session) are stored in Windows Credential Manager, not in the app or its database.</li>
              <li>Preferences on this page are kept on this computer only.</li>
              {usingMock() ? <li className="text-fg-3">Preview mode: this window is running on demo data, not a real mail engine.</li> : null}
            </ul>
            <Button size="sm" variant="ghost" icon={Keyboard} className="mt-3 -ml-2" onClick={() => m.setOverlay("shortcuts")}>
              Keyboard shortcuts
            </Button>
          </section>
        </div>
      </Modal>
      {removing ? (
        <ConfirmDialog
          title={`Remove ${removing.email}?`}
          body={
            removing.provider === "unlisted"
              ? "This signs you out of unlisted on this PC and deletes the local copy of this account's mail. Mail on the server is not touched. You can sign in again at any time."
              : "This deletes the local copy of this account's mail and its stored password. Mail on the server is not touched. You can add the account again at any time."
          }
          confirmLabel={removing.provider === "unlisted" ? "Sign out and remove" : "Remove account"}
          busy={busy}
          onCancel={() => setRemoving(null)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </>
  );
}
