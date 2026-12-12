import { useMemo, useRef, useState } from "react";
import {
  Archive,
  CaretUpDown,
  FolderSimple,
  NotePencil,
  PaperPlaneTilt,
  PencilSimpleLine,
  Prohibit,
  Stack,
  Star,
  Trash,
  Tray,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { Menu } from "../../components/Menu";
import type { MenuItem } from "../../components/Menu";
import { currentDrag } from "../dnd";
import { formatBytes } from "../format";
import { ROLE_LABEL, SIDEBAR_ROLES } from "../model";
import type { Account, Folder, ViewSpec, ViewTarget } from "../model";
import type { MoveTarget } from "../store";

const ROLE_ICON: Record<string, Icon> = {
  inbox: Tray,
  drafts: NotePencil,
  sent: PaperPlaneTilt,
  archive: Archive,
  junk: Prohibit,
  trash: Trash,
};

export interface SidebarProps {
  accounts: Account[];
  folders: Folder[];
  view: ViewSpec;
  onSelect: (view: ViewSpec) => void;
  onCompose: () => void;
  canCompose: boolean;
  /** Messages dragged onto a folder. Returns nothing: the store reports problems itself. */
  onDropKeys: (keys: string[], target: MoveTarget) => void;
  /** Called after a choice so the mobile drawer can close. */
  onNavigate?: () => void;
  footer: React.ReactNode;
}

function sameTarget(a: ViewTarget, b: ViewTarget): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function Sidebar(p: SidebarProps) {
  const { accounts, folders, view } = p;
  const scopeBtn = useRef<HTMLButtonElement>(null);
  const [scopeMenu, setScopeMenu] = useState<DOMRect | null>(null);
  const [dropOver, setDropOver] = useState<string | null>(null);

  const scopeAccounts = view.scope === "unified" ? accounts : accounts.filter((a) => a.id === view.scope);
  const scopeIds = new Set(scopeAccounts.map((a) => a.id));

  const roleCount = (role: string): number =>
    folders.filter((f) => f.role === role && scopeIds.has(f.accountId)).reduce((n, f) => n + f.unread, 0);

  const customFolders = useMemo(() => {
    const rows: { folder: Folder; depth: number }[] = [];
    for (const a of scopeAccounts) {
      const mine = folders.filter((f) => f.accountId === a.id && f.role === null);
      const byParent = new Map<string | null, Folder[]>();
      for (const f of mine) {
        const parent = f.parentId && mine.some((m) => m.id === f.parentId) ? f.parentId : null;
        byParent.set(parent, [...(byParent.get(parent) ?? []), f]);
      }
      const walk = (parent: string | null, depth: number) => {
        const kids = (byParent.get(parent) ?? []).sort((x, y) => x.sortOrder - y.sortOrder || x.name.localeCompare(y.name));
        for (const f of kids) {
          rows.push({ folder: f, depth });
          walk(f.id, depth + 1);
        }
      };
      walk(null, 0);
    }
    return rows;
  }, [folders, scopeAccounts]);

  const usedKnown = scopeAccounts.every((a) => a.usedBytes !== null);
  const used = scopeAccounts.reduce((n, a) => n + (a.usedBytes ?? 0), 0);
  const quota = scopeAccounts.reduce((n, a) => n + (a.quotaBytes ?? 0), 0);
  const haveQuota = scopeAccounts.some((a) => a.quotaBytes !== null && a.quotaBytes > 0);

  const scopeLabel = view.scope === "unified" ? "All mailboxes" : (scopeAccounts[0]?.address ?? "Mailbox");

  const scopeItems: MenuItem[] = [
    {
      id: "unified",
      label: "All mailboxes",
      hint: "Unified",
      checked: view.scope === "unified",
      onSelect: () => p.onSelect({ ...view, scope: "unified", target: view.target.type === "folder" ? { type: "role", role: "inbox" } : view.target }),
    },
    ...accounts.map((a, i): MenuItem => ({
      id: a.id,
      label: a.address,
      checked: view.scope === a.id,
      ...(i === 0 ? { separatorBefore: true } : {}),
      onSelect: () => p.onSelect({ ...view, scope: a.id, target: view.target.type === "folder" ? { type: "role", role: "inbox" } : view.target }),
    })),
  ];

  const select = (target: ViewTarget, scope: ViewSpec["scope"] = view.scope) => {
    p.onSelect({ ...view, scope, target, search: "", unreadOnly: false });
    p.onNavigate?.();
  };

  const item = (opts: {
    id: string;
    label: string;
    icon: Icon;
    target: ViewTarget;
    count?: number;
    depth?: number;
    scope?: ViewSpec["scope"];
    drop?: MoveTarget;
    hint?: string;
  }) => {
    const active = sameTarget(view.target, opts.target) && (opts.scope === undefined || opts.scope === view.scope);
    const Ic = opts.icon;
    const isDrop = dropOver === opts.id;
    return (
      <li key={opts.id}>
        <button
          type="button"
          aria-current={active ? "page" : undefined}
          onClick={() => select(opts.target, opts.scope)}
          onDragOver={(e) => {
            if (!opts.drop || !currentDrag()) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            if (dropOver !== opts.id) setDropOver(opts.id);
          }}
          onDragLeave={() => setDropOver((cur) => (cur === opts.id ? null : cur))}
          onDrop={(e) => {
            e.preventDefault();
            setDropOver(null);
            const keys = currentDrag();
            if (opts.drop && keys?.length) p.onDropKeys(keys, opts.drop);
          }}
          style={{ paddingLeft: 10 + (opts.depth ?? 0) * 12 }}
          className={`group relative flex h-9 w-full items-center gap-2.5 rounded-[10px] pr-2.5 text-left text-sm transition-colors duration-150 ${
            isDrop
              ? "bg-accent-subtle text-fg outline outline-1 outline-accent"
              : active
                ? "bg-active font-medium text-fg"
                : "text-fg-2 hover:bg-hover hover:text-fg"
          }`}
        >
          {active && <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] rounded-full bg-accent shadow-[0_0_10px_var(--accent-glow)]" />}
          <Ic size={17} weight={active ? "fill" : "regular"} aria-hidden="true" className={`shrink-0 ${active ? "text-accent" : ""}`} />
          <span className="min-w-0 flex-1 truncate">{opts.label}</span>
          {opts.hint && <span className="max-w-[40%] shrink-0 truncate text-2xs text-fg-3">{opts.hint}</span>}
          {opts.count !== undefined && opts.count > 0 && (
            <span className={`shrink-0 font-mono text-[0.6875rem] tabular-nums ${active ? "text-fg" : "text-fg-3"}`} aria-label={`${opts.count} unread`}>
              {opts.count > 999 ? "999+" : opts.count}
            </span>
          )}
        </button>
      </li>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-2.5 px-3 pb-3 pt-1">
        <button
          ref={scopeBtn}
          type="button"
          aria-haspopup="menu"
          aria-expanded={scopeMenu !== null}
          aria-label={`Mailbox: ${scopeLabel}`}
          disabled={accounts.length === 0}
          onClick={() => setScopeMenu(scopeBtn.current?.getBoundingClientRect() ?? null)}
          className="flex h-9 w-full items-center gap-2 rounded-[10px] border border-line px-3 text-left text-[0.8125rem] text-fg-2 transition-colors duration-150 hover:border-line-strong hover:bg-hover hover:text-fg disabled:text-fg-off"
        >
          <span className="min-w-0 flex-1 truncate">{accounts.length === 0 ? "No mailbox" : scopeLabel}</span>
          <CaretUpDown size={12} aria-hidden="true" className="shrink-0 text-fg-3" />
        </button>
        <button
          type="button"
          onClick={p.onCompose}
          disabled={!p.canCompose}
          title={p.canCompose ? "Compose (c)" : "Connect a mailbox to compose"}
          className="flex h-10 w-full items-center justify-center gap-2 rounded-[10px] bg-accent px-3 text-sm font-semibold text-accent-fg transition-[background-color,box-shadow,transform] duration-200 hover:bg-accent-hover hover:shadow-[0_0_24px_0_var(--accent-glow)] active:translate-y-px disabled:cursor-not-allowed disabled:bg-active disabled:text-fg-off disabled:shadow-none"
        >
          <PencilSimpleLine size={16} aria-hidden="true" />
          Compose
        </button>
      </div>

      <nav aria-label="Folders" className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        <ul className="m-0 flex list-none flex-col gap-px p-0">
          {SIDEBAR_ROLES.map((role) => {
            const exists = folders.some((f) => f.role === role && scopeIds.has(f.accountId));
            if (!exists) return null;
            return item({
              id: `role:${role}`,
              label: ROLE_LABEL[role] ?? role,
              icon: ROLE_ICON[role] ?? FolderSimple,
              target: { type: "role", role },
              count: role === "drafts" || role === "sent" || role === "trash" ? 0 : roleCount(role),
              drop: { role },
            });
          })}
          {item({ id: "starred", label: "Starred", icon: Star, target: { type: "starred" } })}
          {item({ id: "all", label: "All Mail", icon: Stack, target: { type: "all" } })}
        </ul>
        {customFolders.length > 0 && (
          <>
            <h2 className="m-0 mt-5 px-2.5 pb-1.5 font-mono text-[0.6875rem] font-medium uppercase tracking-[0.08em] text-fg-3">Folders</h2>
            <ul className="m-0 flex list-none flex-col gap-px p-0">
              {customFolders.map(({ folder, depth }) =>
                item({
                  id: `folder:${folder.id}`,
                  label: folder.name,
                  icon: FolderSimple,
                  target: { type: "folder", folderId: folder.id },
                  count: folder.unread,
                  depth,
                  scope: folder.accountId,
                  drop: { folderId: folder.id },
                  ...(view.scope === "unified" ? { hint: accounts.find((a) => a.id === folder.accountId)?.address.split("@")[0] ?? "" } : {}),
                }),
              )}
            </ul>
          </>
        )}
      </nav>

      {haveQuota && (
        <div className="shrink-0 border-t border-line px-4 py-3">
          <div className="flex items-baseline justify-between font-mono text-[0.6875rem] text-fg-3">
            <span>Storage</span>
            <span className="tabular-nums">
              {usedKnown ? formatBytes(used) : "Usage unknown"} of {formatBytes(quota)}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="Storage used"
            aria-valuemin={0}
            aria-valuemax={quota}
            {...(usedKnown ? { "aria-valuenow": Math.min(used, quota) } : { "aria-valuetext": "Usage unknown" })}
            className="mt-2 h-1 overflow-hidden rounded-full bg-active"
          >
            {usedKnown && <div className="h-full rounded-full bg-accent/80" style={{ width: `${Math.min(100, (used / quota) * 100)}%` }} />}
          </div>
        </div>
      )}
      <div className="shrink-0 border-t border-line p-2">{p.footer}</div>

      {scopeMenu && (
        <Menu
          label="Choose mailbox"
          items={scopeItems}
          anchor={{ rect: scopeMenu }}
          returnFocusTo={scopeBtn.current}
          minWidth={scopeMenu.width}
          onClose={() => setScopeMenu(null)}
        />
      )}
    </div>
  );
}
