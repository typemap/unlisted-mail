import { JmapClient, JmapError, MAX_LIMIT } from "./jmap/client";
import type { Responses } from "./jmap/client";
import {
  emailChanges,
  emailDestroy,
  emailDetailGet,
  emailState,
  emailSummaryGet,
  emailUpdate,
  identityGet,
  mailboxGet,
  queryAndGet,
  threadWithEmails,
  KEYWORD,
} from "./jmap/builders";
import type { EmailPatch } from "./jmap/builders";
import type { ChangesResult, EmailGetResult, EmailQueryResult, Id, JmapIdentity, JmapMailbox, MethodCall } from "./jmap/types";
import {
  DEFAULT_VIEW,
  accountQueries,
  compareNewest,
  emailKey,
  folderByRole,
  matchesView,
  splitKey,
  toFolder,
  toSummary,
  viewKey,
} from "./model";
import type { Account, Folder, Identity, MailSummary, ViewSpec } from "./model";
import { toDetail } from "./detail";
import type { MailDetail } from "./detail";

export const PAGE_SIZE = 50;

export interface MailboxInfo {
  id: Id;
  address: string;
  displayName: string | null;
  usedBytes: number | null;
  quotaBytes: number | null;
}

export type NoticeKind = "error" | "info";
export interface Notice {
  id: number;
  kind: NoticeKind;
  text: string;
  /** Present for reversible actions (archive, delete, move). */
  undo?: () => void;
}

export interface ListState {
  keys: string[];
  status: "idle" | "loading" | "ready" | "error";
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
}

export interface MailState {
  boot: "loading" | "ready" | "error";
  bootError: string | null;
  accounts: Account[];
  folders: Folder[];
  identities: Identity[];
  emails: Record<string, MailSummary>;
  view: ViewSpec;
  list: ListState;
  online: boolean;
  notice: Notice | null;
}

export interface StoreDeps {
  jmap: JmapClient;
  /** GET /mailboxes: addresses, names and quota for the user's mailboxes. */
  fetchMailboxes: () => Promise<MailboxInfo[]>;
}

interface Buffer {
  keys: string[];
  exhausted: boolean;
}

/** Description of one local change: what the email looks like before and after. */
interface Change {
  prev: MailSummary;
  next: MailSummary | null; // null = destroyed
}

export type MoveTarget = { role: string } | { folderId: Id };

const initialList: ListState = { keys: [], status: "idle", loadingMore: false, error: null, hasMore: false };

export class MailStore {
  private state: MailState = {
    boot: "loading",
    bootError: null,
    accounts: [],
    folders: [],
    identities: [],
    emails: {},
    view: DEFAULT_VIEW,
    list: initialList,
    online: true,
    notice: null,
  };
  private listeners = new Set<() => void>();
  private buffers = new Map<Id, Buffer>();
  private states = new Map<Id, string>();
  private pending = new Map<string, number>();
  private details = new Map<string, Promise<MailDetail>>();
  private token = 0;
  private noticeSeq = 0;
  private syncing: Promise<void> | null = null;

  constructor(private readonly deps: StoreDeps) {}

  get jmap(): JmapClient {
    return this.deps.jmap;
  }

  // ------------------------------------------------------------------------------------------------ plumbing

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = (): MailState => this.state;

  private set(patch: Partial<MailState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
  private setList(patch: Partial<ListState>): void {
    this.set({ list: { ...this.state.list, ...patch } });
  }

  private reachable(e: unknown): void {
    if (e instanceof JmapError && e.isNetwork) {
      if (this.state.online) this.set({ online: false });
    }
  }
  /** Browser connectivity events (navigator online/offline). A real answer from the server overrides it. */
  setConnectivity(online: boolean): void {
    if (this.state.online !== online) this.set({ online });
  }
  private markOnline(): void {
    if (!this.state.online) this.set({ online: true });
  }

  notify(kind: NoticeKind, text: string, undo?: () => void): void {
    const notice: Notice = { id: ++this.noticeSeq, kind, text, ...(undo ? { undo } : {}) };
    this.set({ notice });
  }
  dismissNotice(id?: number): void {
    if (this.state.notice && (id === undefined || this.state.notice.id === id)) this.set({ notice: null });
  }

  // ------------------------------------------------------------------------------------------------ boot

  async boot(): Promise<void> {
    this.set({ boot: "loading", bootError: null });
    try {
      const session = await this.deps.jmap.session();
      let infos: MailboxInfo[] = [];
      try {
        infos = await this.deps.fetchMailboxes();
      } catch {
        /* addresses fall back to the session account names */
      }
      const byId = new Map(infos.map((i) => [i.id, i]));
      const accounts: Account[] = Object.entries(session.accounts).map(([id, a]) => {
        const info = byId.get(id);
        return {
          id,
          address: info?.address ?? a.name,
          displayName: info?.displayName?.trim() || info?.address || a.name,
          usedBytes: info?.usedBytes ?? null,
          quotaBytes: info?.quotaBytes ?? null,
        };
      });
      accounts.sort((x, y) => x.address.localeCompare(y.address));
      if (accounts.length === 0) {
        this.set({ boot: "ready", accounts: [], folders: [], identities: [], list: { ...initialList, status: "ready" } });
        return;
      }
      const groups: MethodCall[][] = accounts.map((a) => [
        mailboxGet(a.id, `mb-${a.id}`),
        identityGet(a.id, `id-${a.id}`),
        emailState(a.id, `st-${a.id}`),
      ]);
      const res = await this.deps.jmap.batch(groups);
      const folders: Folder[] = [];
      const identities: Identity[] = [];
      const failed: string[] = [];
      for (const a of accounts) {
        const mb = res.tryGet<{ list: JmapMailbox[] }>(`mb-${a.id}`);
        if (!mb) {
          failed.push(a.address);
          continue;
        }
        for (const m of mb.list) folders.push(toFolder(a.id, m));
        const ids = res.tryGet<{ list: JmapIdentity[] }>(`id-${a.id}`);
        for (const i of ids?.list ?? []) identities.push({ accountId: a.id, id: i.id, name: i.name, email: i.email });
        const st = res.tryGet<{ state: string }>(`st-${a.id}`);
        if (st) this.states.set(a.id, st.state);
      }
      this.markOnline();
      this.set({ boot: "ready", accounts, folders, identities });
      if (failed.length) this.notify("error", `Could not load ${failed.join(", ")}.`);
      await this.setView(this.state.view, true);
    } catch (e) {
      this.reachable(e);
      this.set({ boot: "error", bootError: e instanceof Error ? e.message : "Could not load your mailboxes" });
    }
  }

  // ------------------------------------------------------------------------------------------------ list

  async setView(view: ViewSpec, force = false): Promise<void> {
    if (!force && viewKey(view) === viewKey(this.state.view) && this.state.list.status !== "error") return;
    const token = ++this.token;
    this.buffers = new Map();
    this.set({ view, list: { ...initialList, status: "loading" } });
    await this.fetchPages(token, "replace");
  }

  /** Re-runs the first page of the current view (retry button, pull to refresh). */
  refresh(): Promise<void> {
    return this.setView(this.state.view, true);
  }

  async loadMore(): Promise<void> {
    const { list } = this.state;
    if (list.status !== "ready" || list.loadingMore || !list.hasMore) return;
    const token = this.token;
    this.setList({ loadingMore: true });
    await this.fetchPages(token, "append");
  }

  /**
   * mode replace: first page for every account (initial load).
   * mode append: next page of every account that is not exhausted.
   * mode head: first page merged into what is loaded (incremental sync).
   */
  private async fetchPages(token: number, mode: "replace" | "append" | "head"): Promise<void> {
    const { view, accounts, folders } = this.state;
    const queries = accountQueries(view, accounts, folders);
    const targets = queries.filter((q) => mode !== "append" || !this.buffers.get(q.accountId)?.exhausted);
    const groups = targets.map((q) =>
      queryAndGet(q.accountId, `l-${q.accountId}`, {
        filter: q.filter,
        position: mode === "append" ? (this.buffers.get(q.accountId)?.keys.length ?? 0) : 0,
        limit: PAGE_SIZE,
      }),
    );
    let res: Responses;
    try {
      res = await this.deps.jmap.batch(groups);
    } catch (e) {
      if (token !== this.token) return;
      this.reachable(e);
      const message = e instanceof Error ? e.message : "Could not load messages";
      if (mode === "replace") this.setList({ status: "error", error: message, loadingMore: false });
      else this.setList({ loadingMore: false });
      return;
    }
    if (token !== this.token) return; // the user moved on to another view

    const emails = { ...this.state.emails };
    let failure: string | null = null;
    for (const q of targets) {
      const tag = `l-${q.accountId}`;
      const qr = res.tryGet<EmailQueryResult>(`${tag}-q`);
      const gr = res.tryGet<EmailGetResult>(`${tag}-g`);
      if (!qr || !gr) {
        failure = `Could not load messages for ${accounts.find((a) => a.id === q.accountId)?.address ?? "a mailbox"}`;
        if (!this.buffers.has(q.accountId)) this.buffers.set(q.accountId, { keys: [], exhausted: true });
        continue;
      }
      const fresh = new Map(gr.list.map((e) => [e.id, toSummary(q.accountId, e)]));
      const keys = qr.ids.filter((id) => fresh.has(id)).map((id) => emailKey(q.accountId, id));
      for (const s of fresh.values()) if (!this.pending.has(s.key)) emails[s.key] = s;
      const full = qr.ids.length >= PAGE_SIZE;
      if (mode === "head") {
        this.mergeHead(q.accountId, keys, full, emails);
      } else {
        const buf = mode === "replace" ? { keys: [] as string[], exhausted: false } : (this.buffers.get(q.accountId) ?? { keys: [], exhausted: false });
        const have = new Set(buf.keys);
        for (const k of keys) if (!have.has(k)) buf.keys.push(k);
        buf.exhausted = !full;
        this.buffers.set(q.accountId, buf);
      }
    }
    this.markOnline();
    this.state = { ...this.state, emails };
    this.setList({ ...this.derive(), status: "ready", loadingMore: false, error: null });
    if (failure) this.notify("error", failure);
  }

  private mergeHead(accountId: Id, fresh: string[], full: boolean, emails: Record<string, MailSummary>): void {
    const buf = this.buffers.get(accountId) ?? { keys: [], exhausted: false };
    const freshSet = new Set(fresh);
    const oldestFresh = full ? (fresh.length ? (emails[fresh[fresh.length - 1] as string]?.ts ?? 0) : 0) : -Infinity;
    // Anything newer than the oldest fresh row that the server no longer returns is gone from this view.
    const kept = buf.keys.filter((k) => freshSet.has(k) || (emails[k]?.ts ?? 0) < oldestFresh || this.pending.has(k));
    const have = new Set(kept);
    for (const k of fresh) if (!have.has(k)) kept.push(k);
    buf.keys = kept;
    if (!full) buf.exhausted = true;
    this.buffers.set(accountId, buf);
  }

  /** Display list: merged by receivedAt, cut where an account that has more pages may still hide older rows. */
  private derive(): { keys: string[]; hasMore: boolean } {
    const emails = this.state.emails;
    const all: MailSummary[] = [];
    let cutoff = -Infinity;
    let hasMore = false;
    for (const buf of this.buffers.values()) {
      const rows = buf.keys.map((k) => emails[k]).filter((m): m is MailSummary => !!m);
      all.push(...rows);
      if (!buf.exhausted) {
        hasMore = true;
        const oldest = rows.length ? Math.min(...rows.map((r) => r.ts)) : Infinity;
        cutoff = Math.max(cutoff, oldest === Infinity ? -Infinity : oldest);
      }
    }
    all.sort(compareNewest);
    const keys = all.filter((m) => m.ts >= cutoff).map((m) => m.key);
    return { keys, hasMore };
  }

  private rederive(): void {
    this.setList(this.derive());
  }

  // ------------------------------------------------------------------------------------------------ folders

  async refreshFolders(): Promise<void> {
    const { accounts } = this.state;
    if (!accounts.length) return;
    try {
      const res = await this.deps.jmap.batch(accounts.map((a) => [mailboxGet(a.id, `mb-${a.id}`)]));
      const folders: Folder[] = [];
      for (const a of accounts) {
        const mb = res.tryGet<{ list: JmapMailbox[] }>(`mb-${a.id}`);
        if (mb) for (const m of mb.list) folders.push(toFolder(a.id, m));
        else folders.push(...this.state.folders.filter((f) => f.accountId === a.id));
      }
      this.markOnline();
      this.set({ folders });
    } catch (e) {
      this.reachable(e);
    }
  }

  folderFor(accountId: Id, role: string): Folder | undefined {
    return folderByRole(this.state.folders, accountId, role);
  }

  // ------------------------------------------------------------------------------------------------ mutations

  private isPending(key: string): boolean {
    return this.pending.has(key);
  }

  /** Optimistic keyword change. */
  setSeen(keys: string[], seen: boolean): Promise<void> {
    return this.mutate(keys, (m) => ({ ...m, keywords: withKeyword(m.keywords, KEYWORD.seen, seen) }));
  }
  setStarred(keys: string[], starred: boolean): Promise<void> {
    return this.mutate(keys, (m) => ({ ...m, keywords: withKeyword(m.keywords, KEYWORD.flagged, starred) }));
  }

  /** Moves to a role folder or a specific folder of the same account. Returns how many emails were skipped (no such folder). */
  async move(keys: string[], target: MoveTarget, label: string): Promise<number> {
    let skipped = 0;
    await this.mutate(
      keys,
      (m) => {
        const dest = "role" in target ? this.folderFor(m.accountId, target.role)?.id : this.state.folders.find((f) => f.id === target.folderId && f.accountId === m.accountId)?.id;
        if (!dest) {
          skipped++;
          return null;
        }
        return { ...m, mailboxIds: { [dest]: true } };
      },
      label,
    );
    if (skipped) {
      const where = "role" in target ? `a ${label} folder` : "that folder";
      this.notify("error", skipped === keys.length ? `Not moved: ${skipped === 1 ? "this message's mailbox has" : "these mailboxes have"} no ${where}.` : `${skipped} message${skipped === 1 ? "" : "s"} skipped: no ${where} in their mailbox.`);
    }
    return skipped;
  }

  /** Permanent delete. Callers confirm first. */
  async destroy(keys: string[]): Promise<void> {
    await this.mutate(keys, () => null, "Deleted permanently", true);
  }

  private async mutate(
    keys: string[],
    fn: (m: MailSummary) => MailSummary | null,
    undoLabel?: string,
    destroy = false,
  ): Promise<void> {
    const changes: Change[] = [];
    for (const key of keys) {
      const prev = this.state.emails[key];
      if (!prev || this.isPending(key)) continue;
      const next = destroy ? null : fn(prev);
      if (!destroy && next === null) continue;
      if (next && sameSummary(prev, next)) continue;
      changes.push({ prev, next });
    }
    if (!changes.length) return;
    await this.commit(changes, undoLabel);
  }

  private async commit(changes: Change[], undoLabel?: string, isUndo = false): Promise<void> {
    for (const c of changes) this.pending.set(c.prev.key, (this.pending.get(c.prev.key) ?? 0) + 1);
    this.applyLocal(changes.map((c) => ({ key: c.prev.key, value: c.next })));

    const byAccount = new Map<Id, Change[]>();
    for (const c of changes) byAccount.set(c.prev.accountId, [...(byAccount.get(c.prev.accountId) ?? []), c]);

    const groups: MethodCall[][] = [];
    for (const [accountId, list] of byAccount) {
      const updates: Record<Id, EmailPatch> = {};
      const destroys: Id[] = [];
      for (const c of list) {
        if (c.next === null) destroys.push(c.prev.id);
        else updates[c.prev.id] = diffPatch(c.prev, c.next);
      }
      const calls: MethodCall[] = [];
      if (Object.keys(updates).length) calls.push(emailUpdate(accountId, `u-${accountId}`, updates));
      if (destroys.length) calls.push(emailDestroy(accountId, `d-${accountId}`, destroys));
      if (calls.length) groups.push(calls);
    }

    const failed: Change[] = [];
    let netError: unknown = null;
    try {
      const res = await this.deps.jmap.batch(groups);
      for (const [accountId, list] of byAccount) {
        const u = res.tryGet<{ notUpdated?: Record<Id, unknown> | null }>(`u-${accountId}`);
        const d = res.tryGet<{ notDestroyed?: Record<Id, unknown> | null }>(`d-${accountId}`);
        const hasU = res.has(`u-${accountId}`);
        const hasD = res.has(`d-${accountId}`);
        for (const c of list) {
          const bad =
            c.next === null
              ? hasD && (d === null || (d.notDestroyed ?? {})[c.prev.id] !== undefined)
              : hasU && (u === null || (u.notUpdated ?? {})[c.prev.id] !== undefined);
          if (bad) failed.push(c);
        }
      }
      this.markOnline();
    } catch (e) {
      netError = e;
      this.reachable(e);
      failed.push(...changes);
    }

    for (const c of changes) {
      const n = (this.pending.get(c.prev.key) ?? 1) - 1;
      if (n <= 0) this.pending.delete(c.prev.key);
      else this.pending.set(c.prev.key, n);
    }

    if (failed.length) {
      this.applyLocal(failed.map((c) => ({ key: c.prev.key, value: c.prev })));
      const offline = netError instanceof JmapError && netError.isNetwork;
      this.notify(
        "error",
        offline
          ? "You are offline. The change was not saved and has been undone."
          : `The server did not accept the change for ${failed.length} message${failed.length === 1 ? "" : "s"}. It has been undone.`,
      );
    } else if (undoLabel && !isUndo) {
      const ok = changes.filter((c) => !failed.includes(c));
      const n = ok.length;
      this.notify(
        "info",
        n === 1 ? `${undoLabel}.` : `${undoLabel}: ${n} messages.`,
        undoLabel === "Deleted permanently"
          ? undefined
          : () => {
              void this.commit(
                ok.map((c) => ({ prev: c.next as MailSummary, next: c.prev })),
                undefined,
                true,
              );
            },
      );
    }
    void this.refreshFolders();
  }

  /** Applies summaries to the store; rows that no longer belong to the view leave the list. */
  private applyLocal(items: { key: string; value: MailSummary | null }[]): void {
    const emails = { ...this.state.emails };
    const { view, folders } = this.state;
    for (const { key, value } of items) {
      const { accountId } = splitKey(key);
      const buf = this.buffers.get(accountId);
      if (value === null) {
        delete emails[key];
        if (buf) buf.keys = buf.keys.filter((k) => k !== key);
        continue;
      }
      emails[key] = value;
      if (!buf) continue;
      const inView = matchesView(value, view, folders);
      const has = buf.keys.includes(key);
      if (!inView && has) buf.keys = buf.keys.filter((k) => k !== key);
      else if (inView && !has) buf.keys.push(key);
    }
    this.state = { ...this.state, emails };
    this.rederive();
  }

  // ------------------------------------------------------------------------------------------------ detail and thread

  /** Fetches the full message once and caches it in memory only (RN-12: nothing is persisted). */
  loadDetail(key: string): Promise<MailDetail> {
    const cached = this.details.get(key);
    if (cached) return cached;
    const { accountId, id } = splitKey(key);
    const p = (async () => {
      const res = await this.deps.jmap.request([emailDetailGet(accountId, "d", [id])]);
      const r = res.get<EmailGetResult>("d", "Email/get");
      const e = r.list[0];
      if (!e) throw new JmapError("method", "notFound", "This message no longer exists");
      return toDetail(accountId, e);
    })();
    this.details.set(key, p);
    p.catch((e) => {
      this.details.delete(key);
      this.reachable(e);
    });
    if (this.details.size > 40) {
      const first = this.details.keys().next();
      if (!first.done) this.details.delete(first.value);
    }
    return p;
  }

  async loadThread(accountId: Id, threadId: Id): Promise<MailSummary[]> {
    const res = await this.deps.jmap.request(threadWithEmails(accountId, "th", threadId));
    const g = res.get<EmailGetResult>("th-g", "Email/get");
    const items = g.list.map((e) => toSummary(accountId, e)).sort((a, b) => a.ts - b.ts);
    // Conversation members outside the current view stay openable (they join the known set, not the list).
    const missing = items.filter((m) => !this.state.emails[m.key]);
    if (missing.length) this.set({ emails: { ...this.state.emails, ...Object.fromEntries(missing.map((m) => [m.key, m])) } });
    return items;
  }

  // ------------------------------------------------------------------------------------------------ incremental sync

  /** One sync pass: Email/changes per account, then patch what changed. Safe to call concurrently. */
  sync(): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = this.runSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async runSync(): Promise<void> {
    const { accounts } = this.state;
    const known = accounts.filter((a) => this.states.has(a.id));
    if (!known.length) return;
    let changed = false;
    let rebuild = false;
    const updatedIds = new Map<Id, Set<Id>>();
    const destroyedKeys: string[] = [];
    try {
      const res = await this.deps.jmap.batch(known.map((a) => [emailChanges(a.id, `ch-${a.id}`, this.states.get(a.id) as string)]));
      for (const a of known) {
        const r = res.tryGet<ChangesResult>(`ch-${a.id}`);
        if (!r) {
          // cannotCalculateChanges or similar: the safe answer is a full reload of the view.
          rebuild = true;
          const st = await this.deps.jmap.request([emailState(a.id, "st")]);
          this.states.set(a.id, st.get<{ state: string }>("st").state);
          continue;
        }
        if (r.newState !== this.states.get(a.id)) changed = true;
        this.states.set(a.id, r.newState);
        for (const id of [...r.created, ...r.updated]) {
          const set = updatedIds.get(a.id) ?? new Set<Id>();
          set.add(id);
          updatedIds.set(a.id, set);
        }
        for (const id of r.destroyed) destroyedKeys.push(emailKey(a.id, id));
        if (r.hasMoreChanges) rebuild = true; // the next pass would continue; a reload is simpler and correct
      }
      this.markOnline();
    } catch (e) {
      this.reachable(e);
      return;
    }
    if (!changed && !rebuild) return;

    if (destroyedKeys.length) {
      this.applyLocal(destroyedKeys.filter((k) => !this.isPending(k)).map((key) => ({ key, value: null })));
      for (const k of destroyedKeys) this.details.delete(k);
    }
    // Messages we already hold: refresh their flags and folders.
    const refetch: MethodCall[][] = [];
    for (const [accountId, ids] of updatedIds) {
      const mine = [...ids].filter((id) => this.state.emails[emailKey(accountId, id)] && !this.isPending(emailKey(accountId, id)));
      for (const id of mine) this.details.delete(emailKey(accountId, id));
      if (mine.length) refetch.push([emailSummaryGet(accountId, `rf-${accountId}`, mine.slice(0, MAX_LIMIT))]);
    }
    try {
      if (refetch.length) {
        const res = await this.deps.jmap.batch(refetch);
        const items: { key: string; value: MailSummary | null }[] = [];
        for (const group of refetch) {
          const call = group[0] as MethodCall;
          const accountId = call[1]["accountId"] as Id;
          const g = res.tryGet<EmailGetResult>(`rf-${accountId}`);
          for (const e of g?.list ?? []) items.push({ key: emailKey(accountId, e.id), value: toSummary(accountId, e) });
        }
        this.applyLocal(items);
      }
    } catch (e) {
      this.reachable(e);
    }
    await this.refreshFolders();
    // Pick up new arrivals and rows that left the view.
    if (this.state.list.status === "ready") {
      const token = this.token;
      if (rebuild) await this.fetchPages(token, "replace");
      else await this.fetchPages(token, "head");
    }
  }
}

function withKeyword(k: Record<string, boolean>, keyword: string, on: boolean): Record<string, boolean> {
  const next = { ...k };
  if (on) next[keyword] = true;
  else delete next[keyword];
  return next;
}

function sameSummary(a: MailSummary, b: MailSummary): boolean {
  return JSON.stringify([a.keywords, a.mailboxIds]) === JSON.stringify([b.keywords, b.mailboxIds]);
}

/** JMAP patch for the difference between two states of an email (keywords per key, mailboxIds as a whole). */
export function diffPatch(prev: MailSummary, next: MailSummary): EmailPatch {
  const patch: EmailPatch = {};
  for (const k of new Set([...Object.keys(prev.keywords), ...Object.keys(next.keywords)])) {
    const was = prev.keywords[k] === true;
    const is = next.keywords[k] === true;
    if (was !== is) patch[`keywords/${k}`] = is ? true : null;
  }
  if (JSON.stringify(prev.mailboxIds) !== JSON.stringify(next.mailboxIds)) patch["mailboxIds"] = next.mailboxIds;
  return patch;
}
