import type { EmailAddress, EmailFilter, Id, JmapEmail, JmapMailbox } from "./jmap/types";
import { KEYWORD } from "./jmap/builders";

export interface Account {
  id: Id;
  address: string;
  displayName: string;
  usedBytes: number | null;
  quotaBytes: number | null;
}

export interface Folder {
  accountId: Id;
  id: Id;
  name: string;
  role: string | null;
  parentId: Id | null;
  sortOrder: number;
  total: number;
  unread: number;
}

export interface Identity {
  accountId: Id;
  id: Id;
  name: string;
  email: string;
}

/** What the message list needs. Detail (bodies, attachments, headers) is fetched on open. */
export interface MailSummary {
  key: string;
  accountId: Id;
  id: Id;
  threadId: Id;
  mailboxIds: Record<Id, boolean>;
  keywords: Record<string, boolean>;
  from: EmailAddress | null;
  to: EmailAddress[];
  subject: string;
  receivedAt: string;
  ts: number;
  preview: string;
  hasAttachment: boolean;
  size: number;
}

export const emailKey = (accountId: Id, id: Id): string => `${accountId}:${id}`;
export function splitKey(key: string): { accountId: Id; id: Id } {
  const i = key.indexOf(":");
  return { accountId: key.slice(0, i), id: key.slice(i + 1) };
}

export function toSummary(accountId: Id, e: JmapEmail): MailSummary {
  const ts = Date.parse(e.receivedAt);
  return {
    key: emailKey(accountId, e.id),
    accountId,
    id: e.id,
    threadId: e.threadId,
    mailboxIds: e.mailboxIds ?? {},
    keywords: e.keywords ?? {},
    from: e.from?.[0] ?? null,
    to: e.to ?? [],
    subject: e.subject ?? "",
    receivedAt: e.receivedAt,
    ts: Number.isFinite(ts) ? ts : 0,
    preview: e.preview ?? "",
    hasAttachment: e.hasAttachment === true,
    size: e.size ?? 0,
  };
}

export function toFolder(accountId: Id, m: JmapMailbox): Folder {
  return {
    accountId,
    id: m.id,
    name: m.name,
    role: m.role ?? null,
    parentId: m.parentId ?? null,
    sortOrder: m.sortOrder ?? 0,
    total: m.totalEmails ?? 0,
    unread: m.unreadEmails ?? 0,
  };
}

export const isUnread = (m: Pick<MailSummary, "keywords">): boolean => !m.keywords[KEYWORD.seen];
export const isStarred = (m: Pick<MailSummary, "keywords">): boolean => m.keywords[KEYWORD.flagged] === true;
export const isDraft = (m: Pick<MailSummary, "keywords">): boolean => m.keywords[KEYWORD.draft] === true;

/** Merge order for the unified list: newest first, id as a stable tiebreaker. */
export function compareNewest(a: MailSummary, b: MailSummary): number {
  return b.ts - a.ts || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Views

/** Roles shown in the sidebar, in order. */
export const SIDEBAR_ROLES = ["inbox", "drafts", "sent", "archive", "junk", "trash"] as const;
export type SidebarRole = (typeof SIDEBAR_ROLES)[number];

export type ViewTarget =
  | { type: "role"; role: string }
  | { type: "folder"; folderId: Id }
  | { type: "starred" }
  | { type: "all" };

export interface ViewSpec {
  /** "unified" merges every mailbox; otherwise a single mailbox (account) id. */
  scope: "unified" | Id;
  target: ViewTarget;
  search: string;
  unreadOnly: boolean;
}

export const DEFAULT_VIEW: ViewSpec = { scope: "unified", target: { type: "role", role: "inbox" }, search: "", unreadOnly: false };

export function viewKey(v: ViewSpec): string {
  return JSON.stringify([v.scope, v.target, v.search, v.unreadOnly]);
}

const and = (conds: EmailFilter[]): EmailFilter | undefined =>
  conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : { operator: "AND", conditions: conds };

export interface AccountQuery {
  accountId: Id;
  filter: EmailFilter | undefined;
}

export function folderByRole(folders: readonly Folder[], accountId: Id, role: string): Folder | undefined {
  return folders.find((f) => f.accountId === accountId && f.role === role);
}

/** One query per account for a view. Accounts without the needed folder (for example no Archive) are skipped. */
export function accountQueries(view: ViewSpec, accounts: readonly Account[], folders: readonly Folder[]): AccountQuery[] {
  const scoped = view.scope === "unified" ? accounts : accounts.filter((a) => a.id === view.scope);
  const out: AccountQuery[] = [];
  for (const a of scoped) {
    const conds: EmailFilter[] = [];
    const t = view.target;
    if (t.type === "role") {
      const f = folderByRole(folders, a.id, t.role);
      if (!f) continue;
      conds.push({ inMailbox: f.id });
    } else if (t.type === "folder") {
      if (!folders.some((f) => f.accountId === a.id && f.id === t.folderId)) continue;
      conds.push({ inMailbox: t.folderId });
    } else if (t.type === "starred") {
      conds.push({ hasKeyword: KEYWORD.flagged });
      const excl = excludedFolderIds(folders, a.id, ["trash"]);
      if (excl.length) conds.push({ inMailboxOtherThan: excl });
    } else {
      const excl = excludedFolderIds(folders, a.id, ["trash", "junk"]);
      if (excl.length) conds.push({ inMailboxOtherThan: excl });
    }
    if (view.unreadOnly) conds.push({ notKeyword: KEYWORD.seen });
    const q = view.search.trim();
    if (q) conds.push({ text: q });
    out.push({ accountId: a.id, filter: and(conds) });
  }
  return out;
}

function excludedFolderIds(folders: readonly Folder[], accountId: Id, roles: string[]): Id[] {
  return folders.filter((f) => f.accountId === accountId && f.role !== null && roles.includes(f.role)).map((f) => f.id);
}

/**
 * Client-side membership test used after local changes and incremental sync. Search text is not evaluated
 * (the server decides), and "unread only" is ignored so that a row you just read does not vanish under your cursor.
 */
export function matchesView(m: MailSummary, view: ViewSpec, folders: readonly Folder[]): boolean {
  if (view.scope !== "unified" && view.scope !== m.accountId) return false;
  const t = view.target;
  const inRole = (roles: string[]) =>
    folders.some((f) => f.accountId === m.accountId && f.role !== null && roles.includes(f.role) && m.mailboxIds[f.id]);
  if (t.type === "role") {
    const f = folderByRole(folders, m.accountId, t.role);
    return !!f && !!m.mailboxIds[f.id];
  }
  if (t.type === "folder") return !!m.mailboxIds[t.folderId];
  if (t.type === "starred") return isStarred(m) && !inRole(["trash"]);
  return !inRole(["trash", "junk"]);
}

export const ROLE_LABEL: Record<string, string> = {
  inbox: "Inbox",
  drafts: "Drafts",
  sent: "Sent",
  archive: "Archive",
  junk: "Spam",
  trash: "Trash",
};

export function viewTitle(view: ViewSpec, folders: readonly Folder[]): string {
  const t = view.target;
  if (t.type === "role") return ROLE_LABEL[t.role] ?? t.role;
  if (t.type === "starred") return "Starred";
  if (t.type === "all") return "All Mail";
  return folders.find((f) => f.id === t.folderId)?.name ?? "Folder";
}

/** Role of the single folder a view shows, when it is one (used for Sent/Drafts display rules and delete semantics). */
export function viewRole(view: ViewSpec): string | null {
  return view.target.type === "role" ? view.target.role : null;
}
