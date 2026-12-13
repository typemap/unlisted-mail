import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { errorMessage, ipc } from "../ipc/client";
import type { Account, AccountId, AppEvent, Folder, MailboxRef, MessageDetail, MessageSummary } from "../ipc/types";
import { buildReply, newCompose } from "../lib/reply";
import type { ComposeInit } from "../lib/reply";
import { getPrefs } from "../lib/prefs";
import { plural } from "../lib/format";

export type View = { kind: "mailbox"; mailbox: MailboxRef } | { kind: "search"; query: string; accountId?: AccountId };
export type Overlay = null | "settings" | "onboarding" | "shortcuts";

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "error";
  undo?: () => void;
}

export interface ListState {
  items: MessageSummary[];
  nextCursor: string | null;
  status: "loading" | "ready" | "error";
  loadingMore: boolean;
  error: string | null;
}

export interface Progress {
  done: number;
  total: number;
  folderId: string;
}

const PAGE = 40;

export function sameMailbox(a: MailboxRef, b: MailboxRef): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface MailStore {
  ready: boolean;
  bootError: string | null;
  accounts: Account[];
  folders: Folder[];
  online: boolean;
  view: View;
  setView: (v: View) => void;
  list: ListState;
  loadMore: () => void;
  reload: () => void;
  activeId: string | null;
  selected: ReadonlySet<string>;
  open: (id: string | null) => void;
  toggleSelect: (id: string) => void;
  rangeSelect: (id: string) => void;
  clearSelection: () => void;
  selectAll: () => void;
  /** Ids an action applies to: the selection if any, otherwise the open message. */
  targets: () => string[];
  archive: (ids?: string[]) => void;
  remove: (ids?: string[]) => void;
  toggleStar: (ids?: string[]) => void;
  setUnread: (unread: boolean, ids?: string[]) => void;
  move: (ids: string[], to: { folderId: string }) => void;
  toasts: Toast[];
  toast: (text: string, tone?: Toast["tone"], undo?: () => void) => void;
  dismissToast: (id: number) => void;
  compose: { key: number; init: ComposeInit } | null;
  openCompose: (init?: ComposeInit) => void;
  reply: (mode: "reply" | "replyAll" | "forward", d: MessageDetail) => void;
  closeCompose: () => void;
  overlay: Overlay;
  setOverlay: (o: Overlay) => void;
  progress: Record<string, Progress>;
  /** External link awaiting confirmation (from the engine's link_requested event or the mock shim). */
  link: string | null;
  requestLink: (url: string | null) => void;
  editingAccount: string | null;
  editAccount: (id: string | null) => void;
  refreshAccounts: () => Promise<void>;
  refreshFolders: () => Promise<void>;
  sync: (accountId?: AccountId) => void;
  accountById: (id: string) => Account | undefined;
  folderById: (id: string) => Folder | undefined;
}

const Ctx = createContext<MailStore | null>(null);

export function useMail(): MailStore {
  const s = useContext(Ctx);
  if (!s) throw new Error("useMail outside MailProvider");
  return s;
}

const INBOX: View = { kind: "mailbox", mailbox: { kind: "unified", role: "inbox" } };

export function MailProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [view, setViewState] = useState<View>(INBOX);
  const [list, setList] = useState<ListState>({ items: [], nextCursor: null, status: "loading", loadingMore: false, error: null });
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [compose, setCompose] = useState<{ key: number; init: ComposeInit } | null>(null);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [link, setLink] = useState<string | null>(null);
  const [editingAccount, setEditingAccount] = useState<string | null>(null);

  const listRef = useRef(list);
  listRef.current = list;
  const viewRef = useRef(view);
  viewRef.current = view;
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const selRef = useRef(selected);
  selRef.current = selected;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const foldersRef = useRef(folders);
  foldersRef.current = folders;
  const reqRef = useRef(0);
  const anchorRef = useRef<string | null>(null);
  const toastSeq = useRef(0);
  const keySeq = useRef(0);

  // ---------- toasts ----------
  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const toast = useCallback(
    (text: string, tone: Toast["tone"] = "info", undo?: () => void) => {
      const id = ++toastSeq.current;
      setToasts((t) => [...t.slice(-3), { id, text, tone, ...(undo ? { undo } : {}) }]);
      window.setTimeout(() => dismissToast(id), undo ? 7000 : tone === "error" ? 8000 : 4000);
    },
    [dismissToast],
  );

  // ---------- accounts / folders ----------
  const refreshAccounts = useCallback(async () => {
    setAccounts(await ipc.listAccounts());
  }, []);
  const refreshFolders = useCallback(async () => {
    setFolders(await ipc.listFolders({}));
  }, []);

  // ---------- list loading ----------
  const fetchPage = useCallback(async (v: View, cursor: string | undefined, limit: number) => {
    if (v.kind === "search") return ipc.search({ query: v.query, accountId: v.accountId, cursor, limit });
    return ipc.listMessages({ mailbox: v.mailbox, cursor, limit });
  }, []);

  const load = useCallback(
    async (v: View, silent: boolean) => {
      const req = ++reqRef.current;
      if (!silent) setList({ items: [], nextCursor: null, status: "loading", loadingMore: false, error: null });
      try {
        const limit = silent ? Math.min(400, Math.max(PAGE, listRef.current.items.length)) : PAGE;
        const page = await fetchPage(v, undefined, limit);
        if (req !== reqRef.current) return;
        setList({ items: page.items, nextCursor: page.nextCursor, status: "ready", loadingMore: false, error: null });
        if (silent) {
          // Ids can change (UIDVALIDITY reset): forget a selection or open message that no longer exists.
          const live = new Set(page.items.map((i) => i.id));
          setSelected((cur) => (cur.size && [...cur].some((id) => !live.has(id)) ? new Set([...cur].filter((id) => live.has(id))) : cur));
          setActiveId((cur) => (cur && !live.has(cur) && page.nextCursor === null ? null : cur));
        }
      } catch (e) {
        if (req !== reqRef.current) return;
        if (silent) return;
        setList({ items: [], nextCursor: null, status: "error", loadingMore: false, error: errorMessage(e) });
      }
    },
    [fetchPage],
  );

  const reload = useCallback(() => void load(viewRef.current, false), [load]);

  const loadMore = useCallback(() => {
    const cur = listRef.current;
    if (!cur.nextCursor || cur.loadingMore || cur.status !== "ready") return;
    const req = reqRef.current;
    setList((l) => ({ ...l, loadingMore: true }));
    fetchPage(viewRef.current, cur.nextCursor, PAGE)
      .then((page) => {
        if (req !== reqRef.current) return;
        setList((l) => {
          const seen = new Set(l.items.map((i) => i.id));
          return { ...l, items: [...l.items, ...page.items.filter((i) => !seen.has(i.id))], nextCursor: page.nextCursor, loadingMore: false };
        });
      })
      .catch((e: unknown) => {
        if (req !== reqRef.current) return;
        setList((l) => ({ ...l, loadingMore: false }));
        toast(`Could not load more: ${errorMessage(e)}`, "error");
      });
  }, [fetchPage, toast]);

  const setView = useCallback(
    (v: View) => {
      setViewState(v);
      viewRef.current = v;
      setActiveId(null);
      setSelected(new Set());
      anchorRef.current = null;
      void load(v, false);
    },
    [load],
  );

  // ---------- boot + events ----------
  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    (async () => {
      try {
        const [a, f] = await Promise.all([ipc.listAccounts(), ipc.listFolders({})]);
        if (dead) return;
        setAccounts(a);
        setFolders(f);
        if (a.length === 0) setOverlay("onboarding");
        setReady(true);
        void load(viewRef.current, false);
        off = await ipc.subscribe((e: AppEvent) => {
          switch (e.type) {
            case "account_status":
              setAccounts((cur) => cur.map((x) => (x.id === e.accountId ? { ...x, status: e.status, ...(e.status === "ok" ? { lastSyncAt: new Date().toISOString() } : {}) } : x)));
              if (e.status === "ok") {
                setProgress((p) => {
                  const rest = { ...p };
                  delete rest[e.accountId];
                  return rest;
                });
              }
              break;
            case "sync_progress":
              setProgress((p) => ({ ...p, [e.accountId]: { done: e.done, total: e.total, folderId: e.folderId } }));
              break;
            case "messages_changed":
              void ipc.listFolders({}).then((f) => !dead && setFolders(f));
              if (listRef.current.status === "ready") void load(viewRef.current, true);
              break;
            case "link_requested":
              setLink(e.url);
              break;
            case "new_mail":
              void ipc.listFolders({}).then((f) => !dead && setFolders(f));
              if (getPrefs().notifications) {
                const acct = accountsRef.current.find((x) => x.id === e.accountId);
                toast(`${plural(e.count, "new message")}${acct ? ` in ${acct.email}` : ""}`);
              }
              break;
          }
        });
        if (dead) off();
      } catch (e) {
        if (!dead) setBootError(errorMessage(e));
      }
    })();
    return () => {
      dead = true;
      off?.();
    };
  }, [load, toast]);

  useEffect(() => {
    const on = () => setOnline(true);
    const offl = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", offl);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", offl);
    };
  }, []);

  // ---------- selection ----------
  const open = useCallback(
    (id: string | null) => {
      setActiveId(id);
      anchorRef.current = id;
      if (!id) return;
      const m = listRef.current.items.find((x) => x.id === id);
      if (m?.unread) {
        setList((l) => ({ ...l, items: l.items.map((x) => (x.id === id ? { ...x, unread: false } : x)) }));
        ipc
          .setFlags({ ids: [id], unread: false })
          .then(refreshFolders)
          .catch((e: unknown) => toast(errorMessage(e), "error"));
      }
    },
    [refreshFolders, toast],
  );

  const toggleSelect = useCallback((id: string) => {
    anchorRef.current = id;
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }, []);

  const rangeSelect = useCallback((id: string) => {
    const items = listRef.current.items;
    const a = items.findIndex((i) => i.id === (anchorRef.current ?? activeRef.current ?? id));
    const b = items.findIndex((i) => i.id === id);
    if (b < 0) return;
    const [lo, hi] = a < 0 ? [b, b] : [Math.min(a, b), Math.max(a, b)];
    setSelected(new Set(items.slice(lo, hi + 1).map((i) => i.id)));
  }, []);

  const clearSelection = useCallback(() => setSelected(new Set()), []);
  const selectAll = useCallback(() => setSelected(new Set(listRef.current.items.map((i) => i.id))), []);

  const targets = useCallback((): string[] => {
    if (selRef.current.size > 0) return [...selRef.current];
    return activeRef.current ? [activeRef.current] : [];
  }, []);

  // ---------- message actions ----------
  /** Removes rows locally and moves focus to a neighbour, so the pane never shows a message that has left the list. */
  const dropRows = useCallback((ids: string[]) => {
    const set = new Set(ids);
    const items = listRef.current.items;
    const act = activeRef.current;
    if (act && set.has(act)) {
      const idx = items.findIndex((i) => i.id === act);
      const next = items.slice(idx + 1).find((i) => !set.has(i.id)) ?? items.slice(0, idx).reverse().find((i) => !set.has(i.id));
      setActiveId(next?.id ?? null);
    }
    setList((l) => ({ ...l, items: l.items.filter((i) => !set.has(i.id)) }));
    setSelected(new Set());
  }, []);

  const moveBack = useCallback(
    async (rows: MessageSummary[]) => {
      const byFolder = new Map<string, string[]>();
      for (const r of rows) byFolder.set(r.folderId, [...(byFolder.get(r.folderId) ?? []), r.id]);
      try {
        for (const [folderId, ids] of byFolder) await ipc.moveMessages({ ids, to: { folderId } });
        void load(viewRef.current, true);
        void refreshFolders();
      } catch (e) {
        toast(`Could not undo: ${errorMessage(e)}`, "error");
      }
    },
    [load, refreshFolders, toast],
  );

  const rowsFor = (ids: string[]): MessageSummary[] => listRef.current.items.filter((i) => ids.includes(i.id));

  const archive = useCallback(
    (given?: string[]) => {
      const ids = given ?? targets();
      const rows = rowsFor(ids).filter((r) => foldersRef.current.find((f) => f.id === r.folderId)?.role !== "archive");
      if (rows.length === 0) {
        if (ids.length) toast("Already in Archive");
        return;
      }
      const rids = rows.map((r) => r.id);
      dropRows(rids);
      ipc
        .moveMessages({ ids: rids, to: { role: "archive" } })
        .then(() => {
          void refreshFolders();
          toast(`Archived ${plural(rids.length, "message")}`, "info", () => void moveBack(rows));
        })
        .catch((e: unknown) => {
          toast(`Archive failed: ${errorMessage(e)}`, "error");
          void load(viewRef.current, true);
        });
    },
    [targets, dropRows, refreshFolders, toast, moveBack, load],
  );

  const remove = useCallback(
    (given?: string[]) => {
      const ids = given ?? targets();
      const rows = rowsFor(ids);
      if (rows.length === 0) return;
      const inTrash = rows.every((r) => foldersRef.current.find((f) => f.id === r.folderId)?.role === "trash");
      const rids = rows.map((r) => r.id);
      dropRows(rids);
      ipc
        .deleteMessages({ ids: rids })
        .then(() => {
          void refreshFolders();
          if (inTrash) toast(`Deleted ${plural(rids.length, "message")} permanently`);
          else toast(`Moved ${plural(rids.length, "message")} to Trash`, "info", () => void moveBack(rows));
        })
        .catch((e: unknown) => {
          toast(`Delete failed: ${errorMessage(e)}`, "error");
          void load(viewRef.current, true);
        });
    },
    [targets, dropRows, refreshFolders, toast, moveBack, load],
  );

  const patchRows = (ids: string[], patch: Partial<MessageSummary>) => {
    const set = new Set(ids);
    setList((l) => ({ ...l, items: l.items.map((i) => (set.has(i.id) ? { ...i, ...patch } : i)) }));
  };

  const toggleStar = useCallback(
    (given?: string[]) => {
      const ids = given ?? targets();
      const rows = rowsFor(ids);
      if (rows.length === 0) return;
      const star = rows.some((r) => !r.starred);
      patchRows(ids, { starred: star });
      ipc.setFlags({ ids, starred: star }).catch((e: unknown) => {
        toast(`Could not update star: ${errorMessage(e)}`, "error");
        void load(viewRef.current, true);
      });
    },
    [targets, toast, load],
  );

  const setUnread = useCallback(
    (unread: boolean, given?: string[]) => {
      const ids = given ?? targets();
      if (ids.length === 0) return;
      patchRows(ids, { unread });
      ipc
        .setFlags({ ids, unread })
        .then(refreshFolders)
        .catch((e: unknown) => {
          toast(`Could not update: ${errorMessage(e)}`, "error");
          void load(viewRef.current, true);
        });
    },
    [targets, toast, load, refreshFolders],
  );

  const move = useCallback(
    (ids: string[], to: { folderId: string }) => {
      const rows = rowsFor(ids);
      dropRows(ids);
      ipc
        .moveMessages({ ids, to })
        .then(() => {
          void refreshFolders();
          toast(`Moved ${plural(ids.length, "message")}`, "info", () => void moveBack(rows));
        })
        .catch((e: unknown) => toast(`Move failed: ${errorMessage(e)}`, "error"));
    },
    [dropRows, refreshFolders, toast, moveBack],
  );

  // ---------- compose ----------
  const openCompose = useCallback((init?: ComposeInit) => {
    const v = viewRef.current;
    let accountId = accountsRef.current[0]?.id ?? "";
    if (v.kind === "mailbox" && v.mailbox.kind === "folder") {
      const f = foldersRef.current.find((x) => x.id === (v.mailbox as { folderId: string }).folderId);
      if (f) accountId = f.accountId;
    }
    setCompose({ key: ++keySeq.current, init: init ?? newCompose(accountId) });
  }, []);
  const reply = useCallback((mode: "reply" | "replyAll" | "forward", d: MessageDetail) => {
    setCompose({ key: ++keySeq.current, init: buildReply(d, mode, accountsRef.current) });
  }, []);
  const closeCompose = useCallback(() => setCompose(null), []);

  const sync = useCallback(
    (accountId?: AccountId) => {
      ipc.syncNow({ accountId }).catch((e: unknown) => toast(`Sync failed: ${errorMessage(e)}`, "error"));
    },
    [toast],
  );

  const store: MailStore = useMemo(
    () => ({
      ready, bootError, accounts, folders, online, view, setView, list, loadMore, reload, activeId, selected, open,
      toggleSelect, rangeSelect, clearSelection, selectAll, targets, archive, remove, toggleStar, setUnread, move,
      toasts, toast, dismissToast, compose, link, requestLink: setLink, editingAccount, editAccount: setEditingAccount, openCompose, reply, closeCompose, overlay, setOverlay, progress,
      refreshAccounts, refreshFolders, sync,
      accountById: (id: string) => accounts.find((a) => a.id === id),
      folderById: (id: string) => folders.find((f) => f.id === id),
    }),
    [ready, bootError, accounts, folders, online, view, setView, list, loadMore, reload, activeId, selected, open, toggleSelect, rangeSelect, clearSelection, selectAll, targets, archive, remove, toggleStar, setUnread, move, toasts, toast, dismissToast, compose, openCompose, reply, closeCompose, overlay, progress, link, editingAccount, refreshAccounts, refreshFolders, sync],
  );

  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}
