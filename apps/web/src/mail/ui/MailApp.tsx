import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { DURATION, EASE_OUT } from "@pm/ui";
import {
  Archive,
  ArrowBendUpLeft,
  ArrowBendUpRight,
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowBendDoubleUpLeft,
  EnvelopeSimple,
  EnvelopeSimpleOpen,
  FolderSimple,
  List as ListIcon,
  PencilSimpleLine,
  Prohibit,
  Star,
  Trash,
  WifiSlash,
  X,
} from "@phosphor-icons/react";
import { fetchMailboxes } from "../../api/mailboxes";
import type { SessionInfo } from "../../api/auth";
import { AccountMenu } from "../../components/AccountMenu";
import { Dialog } from "../../components/Dialog";
import { Menu } from "../../components/Menu";
import { Brand } from "../../components/Brand";
import type { MenuItem } from "../../components/Menu";
import { Splitter } from "../../components/Splitter";
import { Button, Notice } from "../../components/ui";
import { useIsDesktop } from "../../components/useMediaQuery";
import { buildReply } from "../compose/model";
import { ComposerSession, DRAFT_MARKER_KEY } from "../compose/session";
import type { ComposerDeps } from "../compose/session";
import { JmapClient } from "../jmap/client";
import { ROLE_LABEL, emailKey, folderByRole, isStarred, isUnread, viewRole, viewTitle } from "../model";
import type { MailSummary, ViewSpec } from "../model";
import { MailStore } from "../store";
import type { MoveTarget } from "../store";
import { startSync } from "../sync";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import type { RowClick } from "./MessageList";
import { ReadingPane } from "./ReadingPane";
import type { ReplyMode } from "./ReadingPane";
import { Sidebar } from "./Sidebar";

export const SIDEBAR = { min: 180, max: 320, def: 220 } as const;
export const LIST = { min: 260, max: 560, def: 340 } as const;

const SHORTCUTS: [string, string][] = [
  ["j / k", "Next / previous message"],
  ["Enter", "Open message, move focus to it"],
  ["x", "Select message"],
  ["Shift+click, Ctrl+click", "Select a range, add to selection"],
  ["e", "Archive"],
  ["#", "Delete (to Trash; permanent in Trash)"],
  ["s", "Star or unstar"],
  ["u", "Mark read or unread"],
  ["r / a / f", "Reply / reply all / forward"],
  ["c", "Compose"],
  ["/", "Search"],
  ["z", "Undo the last action"],
  ["Esc", "Clear selection, close dialogs"],
  ["Ctrl+Enter", "Send (in the composer)"],
  ["?", "This list"],
];

function useStore(): MailStore {
  const ref = useRef<MailStore | null>(null);
  if (!ref.current) ref.current = new MailStore({ jmap: new JmapClient(), fetchMailboxes: () => fetchMailboxes() });
  return ref.current;
}

export function MailApp({ session, onOpenSettings }: { session: SessionInfo; onOpenSettings: () => void }) {
  const store = useStore();
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const isDesktop = useIsDesktop();

  const [sidebarW, setSidebarW] = useState<number>(SIDEBAR.def);
  const [listW, setListW] = useState<number>(LIST.def);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const [searchText, setSearchText] = useState("");
  const [ctx, setCtx] = useState<{ x: number; y: number; keys: string[] } | null>(null);
  const [moveMenu, setMoveMenu] = useState<{ rect: DOMRect; keys: string[] } | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [confirmDestroy, setConfirmDestroy] = useState<string[] | null>(null);
  const [composer, setComposer] = useState<{ id: number; session: ComposerSession; focus: "to" | "body" } | null>(null);
  const composerSeq = useRef(0);

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLElement | null>(null);
  const moveBtnRef = useRef<HTMLButtonElement>(null);

  // ---------------------------------------------------------------------------------------------- lifecycle

  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void store.boot();
  }, [store]);

  const ready = state.boot === "ready" && state.accounts.length > 0;
  useEffect(() => {
    if (!ready) return;
    return startSync(store);
  }, [ready, store]);

  // ---------------------------------------------------------------------------------------------- derived

  const rows = useMemo(
    () => state.list.keys.map((k) => state.emails[k]).filter((m): m is MailSummary => !!m),
    [state.list.keys, state.emails],
  );
  const ownAddresses = useMemo(() => new Set(state.identities.map((i) => i.email.toLowerCase())), [state.identities]);
  const role = viewRole(state.view);
  const title = viewTitle(state.view, state.folders);
  const openSummary = openKey ? (state.emails[openKey] ?? null) : null;

  // Rows that vanished (archived here or elsewhere) leave the selection.
  useEffect(() => {
    setSelected((cur) => {
      let changed = false;
      const next = new Set<string>();
      for (const k of cur) {
        if (state.emails[k] && state.list.keys.includes(k)) next.add(k);
        else changed = true;
      }
      return changed ? next : cur;
    });
    if (openKey && !state.emails[openKey]) setOpenKey(null);
    if (activeKey && !state.emails[activeKey]) setActiveKey(null);
  }, [state.emails, state.list.keys, openKey, activeKey]);

  // Opening an unread message marks it read (once per open).
  useEffect(() => {
    if (!openKey) return;
    const m = store.getState().emails[openKey];
    if (m && isUnread(m) && m.keywords["$draft"] !== true) void store.setSeen([openKey], true);
  }, [openKey, store]);

  // Search: debounce into the view.
  useEffect(() => {
    if (searchText === state.view.search) return;
    const t = setTimeout(() => void store.setView({ ...store.getState().view, search: searchText }), 300);
    return () => clearTimeout(t);
  }, [searchText, state.view.search, store]);

  // Notices disappear by themselves; errors stay longer.
  const notice = state.notice;
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => store.dismissNotice(notice.id), notice.kind === "error" ? 10_000 : 6_000);
    return () => clearTimeout(t);
  }, [notice, store]);

  const selectView = useCallback(
    (v: ViewSpec) => {
      setSelected(new Set());
      setActiveKey(null);
      setOpenKey(null);
      anchor.current = null;
      setSearchText(v.search);
      void store.setView(v);
    },
    [store],
  );

  // ---------------------------------------------------------------------------------------------- selection

  const targets = useCallback((): string[] => {
    if (selected.size) return [...selected];
    if (activeKey) return [activeKey];
    return openKey ? [openKey] : [];
  }, [selected, activeKey, openKey]);

  const keysNow = state.list.keys;

  const nextAfter = useCallback(
    (keys: string[]): string | null => {
      const set = new Set(keys);
      const idxs = keys.map((k) => keysNow.indexOf(k)).filter((i) => i >= 0);
      if (!idxs.length) return null;
      for (let i = Math.max(...idxs) + 1; i < keysNow.length; i++) if (!set.has(keysNow[i] as string)) return keysNow[i] as string;
      for (let i = Math.min(...idxs) - 1; i >= 0; i--) if (!set.has(keysNow[i] as string)) return keysNow[i] as string;
      return null;
    },
    [keysNow],
  );

  const afterRemoval = useCallback(
    (keys: string[]) => {
      const next = nextAfter(keys);
      setSelected(new Set());
      if (isDesktop && next) {
        setActiveKey(next);
        setOpenKey(next);
        anchor.current = next;
      } else {
        setActiveKey(next);
        setOpenKey(null);
      }
    },
    [nextAfter, isDesktop],
  );

  const focusList = () => listRef.current?.focus({ preventScroll: true });

  const onRowClick = useCallback(
    (key: string, c: RowClick) => {
      const keys = store.getState().list.keys;
      if (c.shift && anchor.current) {
        const a = keys.indexOf(anchor.current);
        const b = keys.indexOf(key);
        if (a >= 0 && b >= 0) setSelected(new Set(keys.slice(Math.min(a, b), Math.max(a, b) + 1)));
        setActiveKey(key);
      } else if (c.toggle) {
        setSelected((cur) => {
          const n = new Set(cur);
          if (n.has(key)) n.delete(key);
          else n.add(key);
          return n;
        });
        anchor.current = key;
        setActiveKey(key);
      } else {
        setSelected(new Set());
        setActiveKey(key);
        setOpenKey(key);
        anchor.current = key;
        focusList();
      }
    },
    [store],
  );

  const moveActive = useCallback(
    (delta: number, extend: boolean) => {
      const keys = store.getState().list.keys;
      if (!keys.length) return;
      const cur = activeKey ?? openKey;
      const i = cur ? keys.indexOf(cur) : -1;
      const n = Math.max(0, Math.min(keys.length - 1, i < 0 ? (delta > 0 ? 0 : keys.length - 1) : i + delta));
      const key = keys[n] as string;
      setActiveKey(key);
      if (extend) {
        const a = anchor.current ? keys.indexOf(anchor.current) : i;
        setSelected(new Set(keys.slice(Math.min(a < 0 ? n : a, n), Math.max(a < 0 ? n : a, n) + 1)));
        if (!anchor.current) anchor.current = cur;
      } else {
        setSelected(new Set());
        setOpenKey(key);
        anchor.current = key;
      }
    },
    [store, activeKey, openKey],
  );

  // ---------------------------------------------------------------------------------------------- actions

  const act = {
    archive: (keys = targets()) => {
      if (!keys.length) return;
      void store.move(keys, { role: "archive" }, "Archived");
      afterRemoval(keys);
    },
    spam: (keys = targets()) => {
      if (!keys.length) return;
      void store.move(keys, { role: "junk" }, "Moved to Spam");
      afterRemoval(keys);
    },
    remove: (keys = targets()) => {
      if (!keys.length) return;
      const inTrash = keys.every((k) => {
        const m = store.getState().emails[k];
        const t = m ? folderByRole(store.getState().folders, m.accountId, "trash") : undefined;
        return !!m && !!t && !!m.mailboxIds[t.id];
      });
      if (inTrash) {
        setConfirmDestroy(keys);
        return;
      }
      void store.move(keys, { role: "trash" }, "Moved to Trash");
      afterRemoval(keys);
    },
    restore: (keys = targets()) => {
      if (!keys.length) return;
      void store.move(keys, { role: "inbox" }, "Restored to Inbox");
      afterRemoval(keys);
    },
    toggleRead: (keys = targets()) => {
      const ms = keys.map((k) => store.getState().emails[k]).filter((m): m is MailSummary => !!m);
      if (!ms.length) return;
      void store.setSeen(keys, ms.some(isUnread));
    },
    toggleStar: (keys = targets()) => {
      const ms = keys.map((k) => store.getState().emails[k]).filter((m): m is MailSummary => !!m);
      if (!ms.length) return;
      void store.setStarred(keys, !ms.every(isStarred));
    },
    moveTo: (keys: string[], target: MoveTarget) => {
      const label = "role" in target ? (ROLE_LABEL[target.role] ?? target.role) : (state.folders.find((f) => f.id === target.folderId)?.name ?? "folder");
      void store.move(keys, target, `Moved to ${label}`);
      afterRemoval(keys);
    },
  };

  // ---------------------------------------------------------------------------------------------- composer

  const composerRef = useRef(composer);
  composerRef.current = composer;

  const makeDeps = useCallback(
    (): ComposerDeps => ({
      jmap: store.jmap,
      identities: () => store.getState().identities,
      folderId: (acc, r) => store.folderFor(acc, r)?.id ?? null,
      marker: {
        set: (v) => {
          try {
            if (v) sessionStorage.setItem(DRAFT_MARKER_KEY, JSON.stringify(v));
            else sessionStorage.removeItem(DRAFT_MARKER_KEY);
          } catch {
            /* storage unavailable: the draft is still on the server */
          }
        },
      },
      onSent: () => {
        store.notify("info", "Message sent.");
        void store.refreshFolders();
        void store.sync();
      },
      onDraftChanged: () => {
        void store.refreshFolders();
        if (viewRole(store.getState().view) === "drafts") void store.sync();
      },
    }),
    [store],
  );

  const openComposer = useCallback((s: ComposerSession, focus: "to" | "body") => {
    void composerRef.current?.session.close();
    setComposer({ id: ++composerSeq.current, session: s, focus });
  }, []);

  const compose = useCallback(() => {
    if (composerRef.current) {
      document.querySelector<HTMLElement>('[role="dialog"][aria-label="Message composer"] input')?.focus();
      return;
    }
    const st = store.getState();
    const accountId = st.view.scope !== "unified" ? st.view.scope : (st.accounts[0]?.id ?? "");
    const ident = st.identities.find((i) => i.accountId === accountId) ?? st.identities[0];
    if (!ident) {
      store.notify("error", "No sending identity is available for this mailbox.");
      return;
    }
    openComposer(
      new ComposerSession(
        { accountId: ident.accountId, identityId: ident.id, to: [], cc: [], bcc: [], subject: "", mode: "rich", body: "", inReplyTo: null, references: null, forwardedAttachments: [] },
        makeDeps(),
      ),
      "to",
    );
  }, [store, makeDeps, openComposer]);

  const replyTo = useCallback(
    async (mode: ReplyMode, detail?: Awaited<ReturnType<MailStore["loadDetail"]>>) => {
      try {
        const key = openKey ?? activeKey;
        const d = detail ?? (key ? await store.loadDetail(key) : null);
        if (!d) return;
        const init = buildReply(mode, d, store.getState().identities);
        if (!init) {
          store.notify("error", "No sending identity is available for this mailbox.");
          return;
        }
        openComposer(new ComposerSession(init, makeDeps()), mode === "forward" ? "to" : "body");
      } catch (e) {
        store.notify("error", e instanceof Error ? e.message : "Could not open the message");
      }
    },
    [openKey, activeKey, store, makeDeps, openComposer],
  );

  const editDraft = useCallback(
    async (m: MailSummary) => {
      try {
        const d = await store.loadDetail(m.key);
        openComposer(ComposerSession.fromDraft(d, makeDeps(), store.getState().identities), "body");
      } catch (e) {
        store.notify("error", e instanceof Error ? e.message : "Could not open the draft");
      }
    },
    [store, makeDeps, openComposer],
  );

  // A draft that was open when the page was reloaded comes back.
  const resumed = useRef(false);
  useEffect(() => {
    if (!ready || resumed.current) return;
    resumed.current = true;
    type Marker = { accountId: string; draftId: string };
    let found: Marker | null;
    try {
      found = JSON.parse(sessionStorage.getItem(DRAFT_MARKER_KEY) ?? "null") as Marker | null;
    } catch {
      found = null;
    }
    const marker = found;
    if (!marker || !store.getState().accounts.some((a) => a.id === marker.accountId)) return;
    store.loadDetail(emailKey(marker.accountId, marker.draftId)).then(
      (d) => openComposer(ComposerSession.fromDraft(d, makeDeps(), store.getState().identities), "body"),
      () => makeDeps().marker?.set(null),
    );
  }, [ready, store, makeDeps, openComposer]);

  const closeComposer = useCallback(() => {
    void composerRef.current?.session.close();
    setComposer(null);
  }, []);
  const discardComposer = useCallback(() => {
    void composerRef.current?.session.discard();
    setComposer(null);
  }, []);

  // ---------------------------------------------------------------------------------------------- keyboard

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], dialog')) return;
      if (t?.closest("button, a, summary") && (e.key === "Enter" || e.key === " ")) return;
      const k = e.key;
      const stop = () => e.preventDefault();
      if (k === "c") { stop(); compose(); }
      else if (k === "/") { stop(); searchRef.current?.focus(); }
      else if (k === "?") { stop(); setHelpOpen(true); }
      else if (k === "j") { stop(); moveActive(1, e.shiftKey); }
      else if (k === "k") { stop(); moveActive(-1, e.shiftKey); }
      else if (k === "J" || k === "K") { stop(); moveActive(k === "J" ? 1 : -1, true); }
      else if (k === "e") { stop(); act.archive(); }
      else if (k === "#" || k === "Delete") { stop(); act.remove(); }
      else if (k === "s") { stop(); act.toggleStar(); }
      else if (k === "u") { stop(); act.toggleRead(); }
      else if (k === "r") { stop(); void replyTo("reply"); }
      else if (k === "a") { stop(); void replyTo("replyAll"); }
      else if (k === "f") { stop(); void replyTo("forward"); }
      else if (k === "x" && activeKey) { stop(); onRowClick(activeKey, { shift: false, toggle: true }); }
      else if (k === "z") { const n = store.getState().notice; if (n?.undo) { stop(); n.undo(); store.dismissNotice(n.id); } }
      else if (k === "Escape") {
        if (selected.size) { stop(); setSelected(new Set()); }
        else if (isDesktop === false && openKey) { stop(); setOpenKey(null); }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // act is rebuilt every render and reads fresh store state through its closures
  }, [compose, moveActive, replyTo, activeKey, selected, openKey, isDesktop, store, onRowClick, targets, nextAfter]);

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setSelected(new Set(store.getState().list.keys));
      }
      return;
    }
    const keys = store.getState().list.keys;
    if (e.key === "ArrowDown") { e.preventDefault(); moveActive(1, e.shiftKey); }
    else if (e.key === "ArrowUp") { e.preventDefault(); moveActive(-1, e.shiftKey); }
    else if (e.key === "Home") { e.preventDefault(); const first = keys[0]; if (first) { setActiveKey(first); setSelected(new Set()); setOpenKey(first); anchor.current = first; } }
    else if (e.key === "End") { e.preventDefault(); const last = keys[keys.length - 1]; if (last) { setActiveKey(last); setSelected(new Set()); setOpenKey(last); anchor.current = last; } }
    else if (e.key === "PageDown") { e.preventDefault(); moveActive(8, e.shiftKey); }
    else if (e.key === "PageUp") { e.preventDefault(); moveActive(-8, e.shiftKey); }
    else if (e.key === " ") { e.preventDefault(); if (activeKey) onRowClick(activeKey, { shift: false, toggle: true }); }
    else if (e.key === "Enter") {
      e.preventDefault();
      const key = activeKey ?? openKey;
      if (!key) return;
      const m = store.getState().emails[key];
      if (role === "drafts" && m) void editDraft(m);
      else {
        setOpenKey(key);
        setSelected(new Set());
        // Move focus into the reading pane so the message can be read with the keyboard.
        setTimeout(() => paneRef.current?.focus(), 0);
      }
    }
  };

  // ---------------------------------------------------------------------------------------------- menus

  const moveItems = (keys: string[]): MenuItem[] => {
    const ms = keys.map((k) => state.emails[k]).filter((m): m is MailSummary => !!m);
    const accountIds = new Set(ms.map((m) => m.accountId));
    const items: MenuItem[] = (["inbox", "archive", "junk", "trash"] as const).map((r) => ({
      id: `r-${r}`,
      label: ROLE_LABEL[r] ?? r,
      icon: r === "inbox" ? <EnvelopeSimple size={14} /> : r === "archive" ? <Archive size={14} /> : r === "junk" ? <Prohibit size={14} /> : <Trash size={14} />,
      onSelect: () => act.moveTo(keys, { role: r }),
    }));
    if (accountIds.size === 1) {
      const acc = [...accountIds][0];
      const custom = state.folders.filter((f) => f.accountId === acc && f.role === null);
      custom.forEach((f, i) =>
        items.push({
          id: `f-${f.id}`,
          label: f.name,
          icon: <FolderSimple size={14} />,
          ...(i === 0 ? { separatorBefore: true } : {}),
          onSelect: () => act.moveTo(keys, { folderId: f.id }),
        }),
      );
    }
    return items;
  };

  const ctxItems = (keys: string[]): MenuItem[] => {
    const single = keys.length === 1 ? state.emails[keys[0] as string] : undefined;
    const ms = keys.map((k) => state.emails[k]).filter((m): m is MailSummary => !!m);
    const anyUnread = ms.some(isUnread);
    const allStarred = ms.length > 0 && ms.every(isStarred);
    const items: MenuItem[] = [];
    if (single) {
      const open = async (mode: ReplyMode) => {
        setOpenKey(single.key);
        try {
          await replyTo(mode, await store.loadDetail(single.key));
        } catch {
          /* replyTo reports its own errors */
        }
      };
      items.push(
        { id: "reply", label: "Reply", icon: <ArrowBendUpLeft size={14} />, shortcut: "r", onSelect: () => void open("reply") },
        { id: "replyall", label: "Reply all", icon: <ArrowBendDoubleUpLeft size={14} />, shortcut: "a", onSelect: () => void open("replyAll") },
        { id: "forward", label: "Forward", icon: <ArrowBendUpRight size={14} />, shortcut: "f", onSelect: () => void open("forward") },
      );
    }
    items.push(
      { id: "read", label: anyUnread ? "Mark as read" : "Mark as unread", icon: anyUnread ? <EnvelopeSimpleOpen size={14} /> : <EnvelopeSimple size={14} />, shortcut: "u", ...(single ? { separatorBefore: true } : {}), onSelect: () => act.toggleRead(keys) },
      { id: "star", label: allStarred ? "Remove star" : "Star", icon: <Star size={14} />, shortcut: "s", onSelect: () => act.toggleStar(keys) },
      { id: "archive", label: "Archive", icon: <Archive size={14} />, shortcut: "e", separatorBefore: true, onSelect: () => act.archive(keys) },
      { id: "move", label: "Move to…", icon: <FolderSimple size={14} />, onSelect: () => setMoveMenu({ rect: new DOMRect(ctx?.x ?? 0, ctx?.y ?? 0, 0, 0), keys }) },
      { id: "spam", label: "Report spam", icon: <Prohibit size={14} />, onSelect: () => act.spam(keys) },
    );
    if (role === "trash") {
      items.push({ id: "restore", label: "Restore", icon: <ArrowCounterClockwise size={14} />, separatorBefore: true, onSelect: () => act.restore(keys) });
      items.push({ id: "destroy", label: "Delete permanently", icon: <Trash size={14} />, danger: true, onSelect: () => setConfirmDestroy(keys) });
    } else {
      items.push({ id: "delete", label: "Delete", icon: <Trash size={14} />, shortcut: "#", danger: true, separatorBefore: true, onSelect: () => act.remove(keys) });
    }
    return items;
  };

  // ---------------------------------------------------------------------------------------------- bulk toolbar

  const bulk = (
    <div role="toolbar" aria-label="Actions for selected messages" className="flex min-w-0 flex-1 items-center gap-0.5">
      <button type="button" aria-label="Clear selection" onClick={() => setSelected(new Set())} className="grid size-8 shrink-0 place-items-center rounded-[10px] text-fg-2 hover:bg-hover">
        <X size={14} aria-hidden="true" />
      </button>
      <span className="mr-1 min-w-0 shrink-0 truncate font-mono text-xs font-medium tabular-nums">{selected.size} selected</span>
      <BulkBtn label="Archive" icon={Archive} onClick={() => act.archive()} />
      <BulkBtn label={role === "trash" ? "Delete permanently" : "Delete"} icon={Trash} onClick={() => act.remove()} />
      {role === "trash" && <BulkBtn label="Restore" icon={ArrowCounterClockwise} onClick={() => act.restore()} />}
      <BulkBtn label="Mark read or unread" icon={EnvelopeSimpleOpen} onClick={() => act.toggleRead()} />
      <BulkBtn label="Star or unstar" icon={Star} onClick={() => act.toggleStar()} />
      <button
        ref={moveBtnRef}
        type="button"
        aria-label="Move to…"
        title="Move to…"
        aria-haspopup="menu"
        onClick={() => moveBtnRef.current && setMoveMenu({ rect: moveBtnRef.current.getBoundingClientRect(), keys: targets() })}
        className="grid size-8 shrink-0 place-items-center rounded-[10px] text-fg-2 hover:bg-hover hover:text-fg"
      >
        <FolderSimple size={16} aria-hidden="true" />
      </button>
    </div>
  );

  // ---------------------------------------------------------------------------------------------- render

  const sidebarEl = (
    <Sidebar
      accounts={state.accounts}
      folders={state.folders}
      view={state.view}
      onSelect={selectView}
      onCompose={compose}
      canCompose={state.identities.length > 0}
      onDropKeys={(keys, target) => act.moveTo(keys, target)}
      onNavigate={() => setDrawer(false)}
      footer={<AccountMenu session={session} placement="up" onOpenSettings={onOpenSettings} />}
    />
  );

  const listEl = (
    <MessageList
      title={title}
      list={state.list}
      rows={rows}
      selected={selected}
      activeKey={activeKey}
      openKey={openKey}
      ownAddresses={ownAddresses}
      roleOfView={role}
      noAccounts={state.boot === "ready" && state.accounts.length === 0}
      search={searchText}
      unreadOnly={state.view.unreadOnly}
      searchRef={searchRef}
      listRef={listRef}
      bulk={bulk}
      onSearch={setSearchText}
      onUnreadOnly={(v) => void store.setView({ ...state.view, unreadOnly: v })}
      onRowClick={onRowClick}
      onOpen={(key) => {
        const m = state.emails[key];
        if (role === "drafts" && m) void editDraft(m);
        else setOpenKey(key);
      }}
      onContext={(key, x, y) => {
        const keys = selected.has(key) ? [...selected] : [key];
        if (!selected.has(key)) {
          setSelected(new Set());
          setActiveKey(key);
          anchor.current = key;
        }
        setCtx({ x, y, keys });
      }}
      onToggleStar={(key) => act.toggleStar([key])}
      onSelectAll={(all) => setSelected(all ? new Set(state.list.keys) : new Set())}
      onKeyNav={onListKey}
      onLoadMore={() => void store.loadMore()}
      onRetry={() => void store.refresh()}
      dragKeys={(key) => (selected.has(key) ? [...selected] : [key])}
    />
  );

  const paneEl = (
    <ReadingPane
      store={store}
      summary={selected.size > 1 ? null : openSummary}
      multiCount={selected.size}
      isDraftView={role === "drafts"}
      onBack={isDesktop ? undefined : () => setOpenKey(null)}
      onReply={(mode, detail) => void replyTo(mode, detail)}
      onEditDraft={(m) => void editDraft(m)}
      onToggleStar={() => openKey && act.toggleStar([openKey])}
      onToggleRead={() => openKey && act.toggleRead([openKey])}
      onArchive={() => openKey && act.archive([openKey])}
      onTrash={() => openKey && act.remove([openKey])}
      onOpenThreadMessage={(m) => {
        // A message of the conversation that is not in this view: show it without changing the list.
        setOpenKey(m.key);
      }}
      paneRef={paneRef}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!state.online && (
        <div role="status" className="flex shrink-0 items-center gap-2 border-b border-line bg-sec-transport-bg px-4 py-2 text-xs text-fg">
          <WifiSlash size={14} weight="bold" aria-hidden="true" className="shrink-0 text-sec-transport" />
          <span className="min-w-0 flex-1">You are offline or the server is unreachable. What is loaded stays readable. Changes cannot be saved until you are back, and the app keeps retrying.</span>
          <Button className="h-6 px-2 text-xs" onClick={() => void store.sync()}>
            Retry now
          </Button>
        </div>
      )}

      {isDesktop ? (
        <div className="grid min-h-0 flex-1" style={{ gridTemplateColumns: `${sidebarW}px 1px ${listW}px 1px minmax(0,1fr)` }}>
          <div aria-label="Mailboxes and folders" role="navigation" className="flex min-h-0 flex-col bg-sidebar/80">
            <div className="flex h-14 shrink-0 items-center gap-2.5 px-4">
              <Brand />
              <span className="pill">Mail</span>
            </div>
            {sidebarEl}
          </div>
          <Splitter label="Resize sidebar" value={sidebarW} min={SIDEBAR.min} max={SIDEBAR.max} defaultValue={SIDEBAR.def} onChange={setSidebarW} />
          <section aria-label="Message list" className="relative flex min-h-0 min-w-0 flex-col bg-surface">
            {state.boot === "error" ? <BootError message={state.bootError} onRetry={() => void store.boot()} /> : listEl}
            <Toast notice={notice} store={store} />
          </section>
          <Splitter label="Resize message list" value={listW} min={LIST.min} max={LIST.max} defaultValue={LIST.def} onChange={setListW} />
          <main aria-label="Reading pane" className="min-h-0 min-w-0 bg-surface">
            {paneEl}
          </main>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <header className="flex h-14 shrink-0 items-center gap-1 border-b border-line px-2">
            <button type="button" aria-label="Open folders" onClick={() => setDrawer(true)} className="grid size-10 place-items-center rounded-[10px] text-fg-2 hover:bg-hover">
              <ListIcon size={18} aria-hidden="true" />
            </button>
            {openKey ? <span className="min-w-0 flex-1 truncate text-[1.0625rem] font-semibold tracking-[-0.015em]">Message</span> : <span className="flex min-w-0 flex-1 items-center gap-2"><Brand /><span className="pill">Mail</span></span>}
            <button type="button" aria-label="Compose" disabled={state.identities.length === 0} onClick={compose} className="grid size-10 place-items-center rounded-[10px] text-accent hover:bg-hover disabled:text-fg-off">
              <PencilSimpleLine size={18} aria-hidden="true" />
            </button>
            <AccountMenu session={session} placement="down" compact onOpenSettings={onOpenSettings} />
          </header>
          {openKey ? (
            <main aria-label="Reading pane" className="min-h-0 flex-1 bg-surface">
              {paneEl}
            </main>
          ) : (
            <section aria-label="Message list" className="relative flex min-h-0 flex-1 flex-col bg-surface">
              {state.boot === "error" ? <BootError message={state.bootError} onRetry={() => void store.boot()} /> : listEl}
              <Toast notice={notice} store={store} />
            </section>
          )}
          <Dialog open={drawer} label="Folders" variant="left" onClose={() => setDrawer(false)}>
            <div className="flex h-full flex-col">
              <div className="flex h-14 shrink-0 items-center justify-between px-4">
                <span className="flex items-center gap-2.5"><Brand /><span className="pill">Mail</span></span>
                <button type="button" aria-label="Close folders" onClick={() => setDrawer(false)} className="grid size-8 place-items-center rounded-[10px] text-fg-2 hover:bg-hover">
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
              {sidebarEl}
            </div>
          </Dialog>
        </div>
      )}

      {composer && (
        <Composer
          key={composer.id}
          session={composer.session}
          identities={state.identities}
          mobile={!isDesktop}
          focus={composer.focus}
          onClose={closeComposer}
          onDiscard={discardComposer}
        />
      )}

      {ctx && <Menu label="Message actions" items={ctxItems(ctx.keys)} anchor={{ x: ctx.x, y: ctx.y }} returnFocusTo={listRef.current} onClose={() => setCtx(null)} />}
      {moveMenu && <Menu label="Move to" items={moveItems(moveMenu.keys)} anchor={{ rect: moveMenu.rect }} returnFocusTo={listRef.current} onClose={() => setMoveMenu(null)} />}

      <Dialog open={helpOpen} label="Keyboard shortcuts" onClose={() => setHelpOpen(false)}>
        <div className="flex max-h-[90dvh] flex-col">
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-5">
            <h2 className="m-0 text-[1.0625rem] font-semibold tracking-tight">Keyboard shortcuts</h2>
            <button type="button" autoFocus aria-label="Close" onClick={() => setHelpOpen(false)} className="grid size-8 place-items-center rounded-[10px] text-fg-2 hover:bg-hover">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 overflow-y-auto px-5 py-4 text-sm">
            {SHORTCUTS.map(([k, d]) => (
              <div key={k} className="contents">
                <dt>
                  <kbd className="rounded-[6px] border border-line-strong bg-hover px-1.5 py-0.5 font-mono text-[0.6875rem] text-fg">{k}</kbd>
                </dt>
                <dd className="m-0 text-fg-2">{d}</dd>
              </div>
            ))}
          </dl>
        </div>
      </Dialog>

      <Dialog open={confirmDestroy !== null} label="Delete permanently" onClose={() => setConfirmDestroy(null)}>
        <div className="flex flex-col gap-3 p-5">
          <h2 className="m-0 text-[1.0625rem] font-semibold tracking-tight">Delete permanently?</h2>
          <p className="m-0 text-sm text-fg-2">
            {confirmDestroy?.length === 1 ? "This message" : `These ${confirmDestroy?.length ?? 0} messages`} will be removed from the server and cannot be restored.
          </p>
          <div className="flex justify-end gap-2">
            <Button autoFocus onClick={() => setConfirmDestroy(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const keys = confirmDestroy ?? [];
                setConfirmDestroy(null);
                void store.destroy(keys);
      afterRemoval(keys);
              }}
            >
              Delete permanently
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

function BulkBtn({ label, icon: Ic, onClick }: { label: string; icon: React.ComponentType<{ size?: number; "aria-hidden"?: "true" }>; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className="grid size-8 shrink-0 place-items-center rounded-[10px] text-fg-2 hover:bg-hover hover:text-fg">
      <Ic size={16} aria-hidden="true" />
    </button>
  );
}

function BootError({ message, onRetry }: { message: string | null; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3 p-4">
      <Notice>{message ?? "Could not load your mailboxes."}</Notice>
      <Button onClick={onRetry}>
        <ArrowClockwise size={14} aria-hidden="true" />
        Try again
      </Button>
    </div>
  );
}

function Toast({ notice, store }: { notice: ReturnType<MailStore["getState"]>["notice"]; store: MailStore }) {
  return (
    <div className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex justify-start">
      <AnimatePresence>
        {notice && (
          <motion.div
            key={notice.id}
            role={notice.kind === "error" ? "alert" : "status"}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: DURATION.base, ease: EASE_OUT }}
            className={`pointer-events-auto flex max-w-full items-center gap-3 rounded-full border bg-raised py-2 pl-4 pr-2.5 text-[0.8125rem] shadow-[0_16px_40px_-12px_#000d] ${
              notice.kind === "error" ? "border-danger/60 text-danger" : "border-line-strong text-fg"
            }`}
          >
            <span className="min-w-0 flex-1">{notice.text}</span>
            {notice.undo && (
              <button
                type="button"
                onClick={() => {
                  notice.undo?.();
                  store.dismissNotice(notice.id);
                }}
                className="shrink-0 rounded-full px-2 font-mono text-xs font-medium text-accent hover:bg-hover"
              >
                Undo
              </button>
            )}
            <button type="button" aria-label="Dismiss" onClick={() => store.dismissNotice(notice.id)} className="grid size-6 shrink-0 place-items-center rounded-full text-fg-3 hover:bg-hover hover:text-fg">
              <X size={10} weight="bold" aria-hidden="true" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
