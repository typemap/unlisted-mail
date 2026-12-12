import { useState } from "react";
import {
  Archive,
  CaretDown,
  CloudSlash,
  FolderSimple,
  Gear,
  NotePencil,
  PaperPlaneTilt,
  PencilSimpleLine,
  Plus,
  Prohibit,
  EnvelopeSimple,
  Star,
  Trash,
  Tray,
  WarningCircle,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { useMail, sameMailbox } from "../state/mail";
import type { MailboxRef, Account, Folder } from "../ipc/types";
import { relativeSync } from "../lib/format";
import { IconButton, Spinner } from "./ui";
import { oauthName } from "./OAuthButton";

const ROLE_ICON: Record<string, Icon> = {
  inbox: Tray,
  unread: EnvelopeSimple,
  starred: Star,
  sent: PaperPlaneTilt,
  drafts: NotePencil,
  archive: Archive,
  junk: Prohibit,
  trash: Trash,
};

const UNIFIED: { role: "inbox" | "unread" | "starred" | "sent" | "drafts" | "archive" | "trash"; label: string }[] = [
  { role: "inbox", label: "Inbox" },
  { role: "unread", label: "Unread" },
  { role: "starred", label: "Starred" },
  { role: "sent", label: "Sent" },
  { role: "drafts", label: "Drafts" },
  { role: "archive", label: "Archive" },
  { role: "trash", label: "Trash" },
];

const ROLE_ORDER = ["inbox", "drafts", "sent", "archive", "junk", "trash"];

function NavItem({ icon: Ic, label, count, active, onClick, indent = false }: { icon: Icon; label: string; count?: number; active: boolean; onClick: () => void; indent?: boolean }) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        aria-current={active ? "page" : undefined}
        className={`group relative flex h-9 w-full items-center gap-2.5 rounded-[10px] pr-2.5 text-left text-sm transition-colors duration-150 ${indent ? "pl-4" : "pl-2.5"} ${
          active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg"
        }`}
      >
        {active ? <span aria-hidden="true" className="absolute -left-1.5 top-1.5 h-6 w-[3px] rounded-full bg-accent" /> : null}
        <Ic size={16} weight={active ? "fill" : "regular"} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count ? (
          <span className="font-mono text-[11px] text-fg" aria-label={`${count} unread`}>
            {count}
          </span>
        ) : null}
      </button>
    </li>
  );
}

function StatusGlyph({ account, syncing }: { account: Account; syncing: boolean }) {
  if (account.status === "auth_error" || account.status === "error")
    return <WarningCircle size={14} className="text-danger" aria-label={account.status === "auth_error" ? "Sign-in needed" : "Error"} />;
  if (account.status === "offline") return <CloudSlash size={14} className="text-fg-3" aria-label="Offline" />;
  if (syncing || account.status === "syncing") return <Spinner size={13} className="text-accent" />;
  return null;
}

export function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const m = useMail();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const mailbox = m.view.kind === "mailbox" ? m.view.mailbox : null;

  const go = (b: MailboxRef) => {
    m.setView({ kind: "mailbox", mailbox: b });
    onNavigate?.();
  };

  const unreadInbox = m.folders.filter((f) => f.role === "inbox").reduce((n, f) => n + f.unread, 0);
  const anySyncing = m.accounts.some((a) => a.status === "syncing");
  const lastSync = m.accounts.map((a) => a.lastSyncAt).filter((x): x is string => !!x).sort().pop() ?? null;
  const prog = Object.values(m.progress);
  const progressText = prog.length ? `${prog.reduce((n, p) => n + p.done, 0)} of ${prog.reduce((n, p) => n + p.total, 0)} headers` : null;

  const folderRows = (a: Account): Folder[] =>
    m.folders
      .filter((f) => f.accountId === a.id)
      .sort((x, y) => {
        const rx = x.role ? ROLE_ORDER.indexOf(x.role) : 99;
        const ry = y.role ? ROLE_ORDER.indexOf(y.role) : 99;
        return rx - ry || x.name.localeCompare(y.name);
      });

  return (
    <nav aria-label="Mailboxes" className="flex h-full min-h-0 flex-col bg-sidebar">
      <div className="px-3 pb-2 pt-3">
        <button
          type="button"
          onClick={() => m.openCompose()}
          disabled={m.accounts.length === 0}
          className="flex h-10 w-full items-center justify-center gap-2 rounded-[10px] bg-accent text-sm font-medium text-accent-fg transition-colors hover:bg-accent-hover disabled:bg-active disabled:text-fg-off"
        >
          <PencilSimpleLine size={16} aria-hidden="true" />
          Compose
          <span className="ml-1 hidden font-mono text-[10px] opacity-60 xl:inline">C</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        <ul className="mt-1 space-y-0.5">
          {UNIFIED.map((u) => {
            const ref: MailboxRef = { kind: "unified", role: u.role };
            return (
              <NavItem
                key={u.role}
                icon={ROLE_ICON[u.role] ?? FolderSimple}
                label={u.label}
                {...(u.role === "inbox" || u.role === "unread" ? { count: unreadInbox } : {})}
                active={!!mailbox && sameMailbox(mailbox, ref)}
                onClick={() => go(ref)}
              />
            );
          })}
        </ul>

        <div className="mt-5 flex items-center justify-between px-2.5">
          <h2 className="font-mono text-[11px] uppercase tracking-[0.08em] text-fg-3">Accounts</h2>
        </div>
        {m.accounts.length === 0 ? <p className="px-2.5 pt-2 text-xs text-fg-3">No accounts yet.</p> : null}
        <div className="mt-1 space-y-1">
          {m.accounts.map((a) => {
            const open = !collapsed[a.id];
            const rows = folderRows(a);
            const unread = rows.filter((f) => f.role === "inbox").reduce((n, f) => n + f.unread, 0);
            return (
              <section key={a.id} aria-label={a.email}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setCollapsed((c) => ({ ...c, [a.id]: open }))}
                  className="flex h-9 w-full items-center gap-2 rounded-[10px] px-2.5 text-left text-sm text-fg transition-colors hover:bg-hover"
                >
                  <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: a.color }} />
                  <span className="min-w-0 flex-1 truncate" title={a.email}>
                    {a.email}
                  </span>
                  <StatusGlyph account={a} syncing={!!m.progress[a.id]} />
                  {!open && unread ? <span className="font-mono text-[11px]">{unread}</span> : null}
                  <CaretDown size={12} aria-hidden="true" className={`shrink-0 text-fg-3 transition-transform duration-150 ${open ? "" : "-rotate-90"}`} />
                </button>
                {a.status === "auth_error" ? (
                  <div className="pb-1 pl-[26px] pr-2.5 text-xs text-fg-3">
                    <p>{a.provider === "unlisted" ? "Your unlisted sign-in has ended." : a.auth === "oauth" ? `Your ${oauthName(a)} sign-in has ended.` : "The server rejected the password."}</p>
                    <button type="button" onClick={() => m.editAccount(a.id)} className="mt-1 rounded-[6px] font-medium text-accent hover:underline">
                      {a.provider === "unlisted" ? "Sign in again" : a.auth === "oauth" ? `Sign in again with ${oauthName(a)}` : "Update password"}
                    </button>
                  </div>
                ) : a.status === "error" || a.status === "offline" ? (
                  <p className="px-2.5 pb-1 pl-[26px] text-xs text-fg-3">{a.status === "offline" ? "Offline. Showing saved mail." : "Sync error. Retrying."}</p>
                ) : null}
                {open ? (
                  <ul className="space-y-0.5 pl-2">
                    {rows.map((f) => (
                      <NavItem
                        key={f.id}
                        icon={f.role ? (ROLE_ICON[f.role] ?? FolderSimple) : FolderSimple}
                        label={f.name}
                        {...(f.role === "inbox" || f.role === null ? { count: f.unread } : {})}
                        active={!!mailbox && mailbox.kind === "folder" && mailbox.folderId === f.id}
                        onClick={() => go({ kind: "folder", folderId: f.id })}
                        indent
                      />
                    ))}
                  </ul>
                ) : null}
              </section>
            );
          })}
        </div>
      </div>

      <div className="flex items-center gap-1 border-t border-line px-3 py-2.5">
        <div className="min-w-0 flex-1" role="status" aria-live="polite">
          <p className="flex items-center gap-1.5 font-mono text-[11px] text-fg-3">
            {!m.online ? (
              <>
                <CloudSlash size={12} aria-hidden="true" /> Offline
              </>
            ) : anySyncing ? (
              <>
                <Spinner size={11} className="text-accent" /> <span className="truncate">Syncing{progressText ? ` ${progressText}` : "…"}</span>
              </>
            ) : (
              <span className="truncate">Synced {relativeSync(lastSync)}</span>
            )}
          </p>
        </div>
        <IconButton icon={Plus} label="Add account" onClick={() => m.setOverlay("onboarding")} />
        <IconButton icon={Gear} label="Settings" onClick={() => m.setOverlay("settings")} />
      </div>
    </nav>
  );
}
