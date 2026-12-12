import { memo, useCallback, useEffect, useLayoutEffect, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode, RefObject } from "react";
import { ArrowClockwise, Paperclip, Star, X, MagnifyingGlass, Tray } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { DURATION, EASE_OUT } from "@pm/ui";
import { Button, Notice } from "../../components/ui";
import { beginDrag, endDrag } from "../dnd";
import { addressLabel } from "../detail";
import { formatListTime } from "../format";
import { isDraft, isStarred, isUnread } from "../model";
import type { MailSummary } from "../model";
import type { ListState } from "../store";

export const ROW_HEIGHT = 72;
const OVERSCAN = 6;

export interface RowClick {
  shift: boolean;
  toggle: boolean;
}

interface RowProps {
  m: MailSummary;
  index: number;
  count: number;
  selected: boolean;
  active: boolean;
  opened: boolean;
  /** Show recipients instead of the sender (Sent, Drafts, messages from my own address). */
  toLine: boolean;
  onClick: (key: string, c: RowClick) => void;
  onOpen: (key: string) => void;
  onContext: (key: string, x: number, y: number) => void;
  onToggleStar: (key: string) => void;
  onDragKeys: (key: string) => string[];
}

const Row = memo(function Row(p: RowProps) {
  const { m } = p;
  const unread = isUnread(m);
  const starred = isStarred(m);
  const draft = isDraft(m);
  const who = p.toLine
    ? `To: ${m.to.length ? m.to.map((a) => addressLabel(a)).join(", ") : "(no recipient)"}`
    : addressLabel(m.from);
  return (
    <div
      role="option"
      id={`msg-${m.key}`}
      aria-selected={p.selected}
      aria-posinset={p.index + 1}
      aria-setsize={p.count}
      data-key={m.key}
      draggable
      onClick={(e: MouseEvent) => p.onClick(m.key, { shift: e.shiftKey, toggle: e.metaKey || e.ctrlKey })}
      onDoubleClick={() => p.onOpen(m.key)}
      onContextMenu={(e) => {
        e.preventDefault();
        p.onContext(m.key, e.clientX, e.clientY);
      }}
      onDragStart={(e) => {
        const keys = p.onDragKeys(m.key);
        beginDrag(e, keys, keys.length === 1 ? m.subject || "(no subject)" : `${keys.length} messages`);
      }}
      onDragEnd={endDrag}
      style={{ position: "absolute", left: 0, right: 0, top: p.index * ROW_HEIGHT, height: ROW_HEIGHT }}
      data-active={p.active || undefined}
      className={`group flex cursor-default select-none items-stretch border-b border-line pl-2 pr-4 transition-colors duration-150 group-focus-visible/list:data-active:outline-2 group-focus-visible/list:data-active:-outline-offset-2 group-focus-visible/list:data-active:outline-ring ${
        p.selected
          ? "bg-accent-subtle"
          : p.opened
            ? "bg-active before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-accent"
            : "hover:bg-hover"
      }`}
    >
      <div className="relative grid w-6 shrink-0 place-items-center" aria-hidden="true">
        {unread && !p.selected && <span className="size-2 rounded-full bg-accent shadow-[0_0_0_3px_var(--accent-glow)] group-hover:opacity-0" />}
        <span
          className={`absolute grid size-3.5 place-items-center rounded-[5px] border ${
            p.selected ? "border-accent bg-accent text-accent-fg opacity-100" : "border-line-strong opacity-0 group-hover:opacity-100"
          }`}
          onClick={(e) => {
            e.stopPropagation();
            p.onClick(m.key, { shift: false, toggle: true });
          }}
        >
          {p.selected && <span className="block h-1.5 w-1 -translate-y-px rotate-45 border-b-2 border-r-2 border-current" />}
        </span>
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-[3px] pl-1">
        <div className="flex items-baseline gap-2">
          <span className={`min-w-0 flex-1 truncate text-[0.875rem] ${unread ? "font-semibold text-fg" : "font-medium text-fg-2"}`}>
            {unread && <span className="sr-only">Unread, </span>}
            {draft && <span className="mr-1 text-xs font-normal text-fg-3">Draft</span>}
            {who}
          </span>
          {m.hasAttachment && (
            <>
              <Paperclip size={12} aria-hidden="true" className="shrink-0 text-fg-3" />
              <span className="sr-only">Has attachment, </span>
            </>
          )}
          <span
            aria-hidden="true"
            onClick={(e) => {
              e.stopPropagation();
              p.onToggleStar(m.key);
            }}
            className={`shrink-0 ${starred ? "text-fg" : "text-fg-off opacity-0 hover:text-fg group-hover:opacity-100"}`}
          >
            <Star size={13} weight={starred ? "fill" : "regular"} />
          </span>
          {starred && <span className="sr-only">Starred, </span>}
          <time dateTime={m.receivedAt} className="shrink-0 font-mono text-[0.6875rem] tabular-nums text-fg-3">
            {formatListTime(m.ts)}
          </time>
        </div>
        <div className={`min-w-0 truncate text-[0.8125rem] ${unread ? "font-medium text-fg" : "text-fg-2"}`}>
          {m.subject || "(no subject)"}
        </div>
        <div className="min-w-0 truncate text-xs text-fg-3">{m.preview}</div>
      </div>
    </div>
  );
});

export interface MessageListProps {
  title: string;
  list: ListState;
  rows: MailSummary[];
  selected: ReadonlySet<string>;
  activeKey: string | null;
  openKey: string | null;
  ownAddresses: ReadonlySet<string>;
  roleOfView: string | null;
  noAccounts: boolean;
  search: string;
  unreadOnly: boolean;
  searchRef: RefObject<HTMLInputElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  bulk: ReactNode;
  onSearch: (q: string) => void;
  onUnreadOnly: (v: boolean) => void;
  onRowClick: (key: string, c: RowClick) => void;
  onOpen: (key: string) => void;
  onContext: (key: string, x: number, y: number) => void;
  onToggleStar: (key: string) => void;
  onSelectAll: (all: boolean) => void;
  onKeyNav: (e: KeyboardEvent<HTMLDivElement>) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  dragKeys: (key: string) => string[];
}

const EMPTY_COPY: Record<string, string> = {
  inbox: "Your inbox is empty.",
  sent: "Nothing sent yet.",
  drafts: "No drafts.",
  archive: "Nothing archived.",
  junk: "No spam.",
  trash: "Trash is empty.",
};

export function MessageList(p: MessageListProps) {
  const scroller = p.listRef;
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    setHeight(el.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [scroller, p.list.status]);

  // Keep the cursor row in view for keyboard navigation.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !p.activeKey) return;
    const i = p.rows.findIndex((r) => r.key === p.activeKey);
    if (i < 0) return;
    const top = i * ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_HEIGHT - el.clientHeight;
  }, [p.activeKey, p.rows, scroller]);

  // Incremental loading: near the end, or when the loaded rows do not even fill the viewport.
  const { onLoadMore } = p;
  const viewport = height || 600; // jsdom reports 0
  const needMore =
    p.list.status === "ready" &&
    p.list.hasMore &&
    !p.list.loadingMore &&
    (p.rows.length * ROW_HEIGHT < viewport + ROW_HEIGHT * 4 || scrollTop + viewport > p.rows.length * ROW_HEIGHT - ROW_HEIGHT * 12);
  useEffect(() => {
    if (needMore) onLoadMore();
  }, [needMore, onLoadMore, p.rows.length]);

  const total = p.rows.length * ROW_HEIGHT;
  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(p.rows.length, Math.ceil((scrollTop + viewport) / ROW_HEIGHT) + OVERSCAN);
  const visible = p.rows.slice(first, last);

  const allSelected = p.rows.length > 0 && p.rows.every((r) => p.selected.has(r.key));
  const someSelected = p.selected.size > 0;

  const onScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => setScrollTop(e.currentTarget.scrollTop), []);

  const hasQuery = p.search.trim().length > 0;
  let body: ReactNode;
  if (p.noAccounts) {
    body = <Empty title="No mailbox connected" hint="Messages appear here once a mailbox has been created for your account." />;
  } else if (p.list.status === "loading" || p.list.status === "idle") {
    body = <Skeleton />;
  } else if (p.list.status === "error") {
    body = (
      <div className="flex flex-col items-start gap-3 p-4">
        <Notice>{p.list.error ?? "Could not load messages."}</Notice>
        <Button onClick={p.onRetry}>
          <ArrowClockwise size={14} aria-hidden="true" />
          Try again
        </Button>
      </div>
    );
  } else if (p.rows.length === 0) {
    body = hasQuery ? (
      <Empty title={`No results for “${p.search.trim()}”`} hint="Search covers sender, recipients, subject and, where the server can read it, the message text." />
    ) : p.unreadOnly ? (
      <Empty title="No unread messages" hint="Turn off the unread filter to see everything." />
    ) : (
      <Empty title={(p.roleOfView && EMPTY_COPY[p.roleOfView]) || "Nothing here."} hint="" />
    );
  } else {
    body = (
      <div
        ref={scroller}
        role="listbox"
        aria-label={`${p.title}, messages`}
        aria-multiselectable="true"
        aria-activedescendant={p.activeKey ? `msg-${p.activeKey}` : undefined}
        tabIndex={0}
        onKeyDown={p.onKeyNav}
        onScroll={onScroll}
        className="group/list relative min-h-0 flex-1 overflow-y-auto outline-none"
      >
        <div role="presentation" style={{ height: total + (p.list.hasMore || p.list.loadingMore ? 36 : 0), position: "relative" }}>
          {visible.map((m, i) => (
            <Row
              key={m.key}
              m={m}
              index={first + i}
              count={p.rows.length}
              selected={p.selected.has(m.key)}
              active={p.activeKey === m.key}
              opened={p.openKey === m.key}
              toLine={p.roleOfView === "sent" || p.roleOfView === "drafts" || (m.from !== null && p.ownAddresses.has(m.from.email.toLowerCase()))}
              onClick={p.onRowClick}
              onOpen={p.onOpen}
              onContext={p.onContext}
              onToggleStar={p.onToggleStar}
              onDragKeys={p.dragKeys}
            />
          ))}
          {(p.list.hasMore || p.list.loadingMore) && (
            <div role="presentation" style={{ position: "absolute", top: total, height: 36, left: 0, right: 0 }} className="grid place-items-center text-xs text-fg-3">
              {p.list.loadingMore ? "Loading more…" : "Scroll for more"}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line pl-4 pr-3">
        {someSelected ? (
          p.bulk
        ) : (
          <>
            <label className="flex items-center" title="Select all">
              <input
                type="checkbox"
                aria-label="Select all messages"
                checked={allSelected}
                disabled={p.rows.length === 0}
                onChange={(e) => p.onSelectAll(e.target.checked)}
                className="size-3.5 accent-[var(--accent)]"
              />
            </label>
            <h2 className="m-0 min-w-0 flex-1 truncate text-[1.0625rem] font-semibold tracking-[-0.015em]">{p.title}</h2>
            <button
              type="button"
              aria-pressed={p.unreadOnly}
              onClick={() => p.onUnreadOnly(!p.unreadOnly)}
              className={`h-7 rounded-full border px-3 font-mono text-[0.6875rem] transition-colors duration-150 ${
                p.unreadOnly ? "border-accent/60 bg-accent-subtle text-accent" : "border-line-strong text-fg-2 hover:border-accent/60 hover:text-fg"
              }`}
            >
              Unread
            </button>
          </>
        )}
      </div>
      <div className="shrink-0 border-b border-line px-3 py-2">
        <div className="flex h-8 items-center gap-2 rounded-full border border-line bg-app px-3 transition-colors duration-150 focus-within:border-ring">
          <MagnifyingGlass size={14} aria-hidden="true" className="shrink-0 text-fg-3" />
          <input
            ref={p.searchRef}
            type="search"
            value={p.search}
            onChange={(e) => p.onSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                if (p.search) p.onSearch("");
                else (e.target as HTMLElement).blur();
              }
            }}
            aria-label="Search messages"
            placeholder="Search  /"
            disabled={p.noAccounts}
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-fg-off [&::-webkit-search-cancel-button]:hidden"
          />
          {p.search && (
            <button type="button" aria-label="Clear search" onClick={() => p.onSearch("")} className="grid size-4 place-items-center rounded-sm text-fg-3 hover:text-fg">
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
        {hasQuery && (
          <p className="m-0 mt-1 text-2xs leading-snug text-fg-3">
            Searched on the server in this view. The text of OpenPGP-encrypted messages is not searchable.
          </p>
        )}
      </div>
      {body}
    </div>
  );
}

function Empty({ title, hint }: { title: string; hint: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: DURATION.slow, ease: EASE_OUT }}
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
    >
      <span aria-hidden="true" className="mb-2 grid size-11 place-items-center rounded-full border border-line-strong bg-raised text-accent">
        <Tray size={20} />
      </span>
      <p className="m-0 text-[0.9375rem] font-semibold tracking-tight text-fg">{title}</p>
      {hint && <p className="m-0 max-w-[32ch] text-xs text-fg-3">{hint}</p>}
    </motion.div>
  );
}

function Skeleton() {
  return (
    <div role="status" aria-label="Loading messages" className="min-h-0 flex-1 overflow-hidden">
      {Array.from({ length: 12 }, (_, i) => (
        <div key={i} style={{ height: ROW_HEIGHT }} className="flex flex-col justify-center gap-2.5 border-b border-line pl-9 pr-4">
          <div className="h-2 animate-pulse rounded-full bg-active" style={{ width: `${30 + ((i * 17) % 30)}%` }} />
          <div className="h-2 animate-pulse rounded-full bg-hover" style={{ width: `${55 + ((i * 11) % 30)}%` }} />
          <div className="h-2 animate-pulse rounded-full bg-hover/70" style={{ width: `${40 + ((i * 7) % 40)}%` }} />
        </div>
      ))}
    </div>
  );
}
