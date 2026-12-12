import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Archive,
  CloudSlash,
  EnvelopeSimple,
  EnvelopeSimpleOpen,
  MagnifyingGlass,
  Paperclip,
  Star,
  Trash,
  Tray,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { useMail } from "../state/mail";
import type { Folder, MessageSummary } from "../ipc/types";
import { displayName, listTime } from "../lib/format";
import { moveActive } from "../lib/nav";
import { Button, EmptyState, IconButton, Spinner } from "./ui";
import { SearchBox } from "./SearchBox";

export const ROW_H = 78;

const SKELETON_W = [62, 48, 70, 55, 66, 44, 58, 52];

function titleFor(view: ReturnType<typeof useMail>["view"], folder: (id: string) => Folder | undefined): string {
  if (view.kind === "search") return "Search";
  const b = view.mailbox;
  if (b.kind === "folder") return folder(b.folderId)?.name ?? "Folder";
  return { inbox: "Inbox", unread: "Unread", starred: "Starred", sent: "Sent", drafts: "Drafts", archive: "Archive", junk: "Spam", trash: "Trash" }[b.role];
}

interface RowProps {
  m: MessageSummary;
  top: number;
  active: boolean;
  selected: boolean;
  anySelected: boolean;
  color: string | null;
  outgoing: boolean;
  onOpen: (e: React.MouseEvent, id: string) => void;
  onCheck: (id: string) => void;
  onStar: (id: string) => void;
}

const Row = memo(function Row({ m, top, active, selected, anySelected, color, outgoing, onOpen, onCheck, onStar }: RowProps) {
  const who = outgoing ? `To: ${m.to.map((a) => displayName(a)).join(", ") || "(no recipient)"}` : displayName(m.from[0]);
  return (
    <div
      role="option"
      id={`row-${m.id}`}
      aria-selected={active || selected}
      aria-label={`${m.unread ? "Unread. " : ""}${who}. ${m.subject || "No subject"}`}
      data-unread={m.unread}
      onClick={(e) => onOpen(e, m.id)}
      style={{ transform: `translateY(${top}px)`, height: ROW_H }}
      className={`group absolute left-0 right-0 flex cursor-default border-b border-line px-3 transition-colors duration-100 ${
        active ? "bg-active" : selected ? "bg-accent-subtle/60" : "hover:bg-hover"
      }`}
    >
      {color ? <span aria-hidden="true" className="absolute bottom-3 left-0 top-3 w-[3px] rounded-r-full" style={{ background: color }} /> : null}
      {active ? <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[2px] bg-accent" style={color ? { left: 3 } : undefined} /> : null}
      <div className="flex w-6 shrink-0 items-start justify-center pt-[17px]">
        <button
          type="button"
          tabIndex={-1}
          aria-label={selected ? "Deselect message" : "Select message"}
          onClick={(e) => {
            e.stopPropagation();
            onCheck(m.id);
          }}
          className={`h-4 w-4 place-items-center rounded-[5px] border ${selected ? "grid border-accent bg-accent text-accent-fg" : anySelected ? "grid border-line-strong" : "hidden border-line-strong group-hover:grid"}`}
        >
          {selected ? <span className="font-mono text-[10px] leading-none">✓</span> : null}
        </button>
        {!selected && !anySelected ? (
          m.unread ? (
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-accent group-hover:hidden" />
          ) : null
        ) : null}
      </div>
      <div className="min-w-0 flex-1 py-2.5 pl-2">
        <div className="flex items-baseline gap-2">
          <span className={`min-w-0 flex-1 truncate text-[13.5px] ${m.unread ? "font-semibold text-fg" : "font-medium text-fg-2"}`}>{who}</span>
          {m.hasAttachments ? <Paperclip size={12} aria-label="Has attachments" className="shrink-0 self-center text-fg-3" /> : null}
          <button
            type="button"
            tabIndex={-1}
            aria-label={m.starred ? "Remove star" : "Add star"}
            onClick={(e) => {
              e.stopPropagation();
              onStar(m.id);
            }}
            className={`shrink-0 self-center ${m.starred ? "text-accent" : "hidden text-fg-3 hover:text-fg group-hover:block"}`}
          >
            <Star size={13} weight={m.starred ? "fill" : "regular"} aria-hidden="true" />
          </button>
          <time dateTime={m.date} className="shrink-0 font-mono text-[11px] text-fg-3">
            {listTime(m.date)}
          </time>
        </div>
        <div className={`mt-0.5 truncate text-[13px] ${m.unread ? "font-medium text-fg" : "text-fg-2"}`}>{m.subject || "(no subject)"}</div>
        <div className="mt-0.5 h-4 truncate text-xs text-fg-3" aria-hidden={m.snippet ? undefined : true}>
          {m.snippet}
        </div>
      </div>
    </div>
  );
});

function BulkBar() {
  const m = useMail();
  const n = m.selected.size;
  return (
    <div className="flex h-[52px] items-center gap-1 border-b border-line px-3" role="toolbar" aria-label="Selected messages">
      <IconButton icon={X} label="Clear selection" onClick={m.clearSelection} />
      <span className="mr-auto pl-1 text-sm font-medium">{n} selected</span>
      <IconButton icon={Archive} label="Archive" shortcut="E" onClick={() => m.archive()} />
      <IconButton icon={Trash} label="Delete" shortcut="#" onClick={() => m.remove()} />
      <IconButton icon={EnvelopeSimpleOpen} label="Mark as read" onClick={() => m.setUnread(false)} />
      <IconButton icon={EnvelopeSimple} label="Mark as unread" shortcut="U" onClick={() => m.setUnread(true)} />
      <IconButton icon={Star} label="Toggle star" shortcut="S" onClick={() => m.toggleStar()} />
    </div>
  );
}

function emptyFor(view: ReturnType<typeof useMail>["view"]) {
  if (view.kind === "search") return { icon: MagnifyingGlass, title: "No results", body: `Nothing matched "${view.query}". Search looks at senders, subjects and message text already synced to this computer.` };
  const b = view.mailbox;
  if (b.kind === "folder") return { icon: Tray, title: "This folder is empty", body: undefined };
  switch (b.role) {
    case "inbox":
      return { icon: Tray, title: "Inbox zero", body: "Nothing waiting for you." };
    case "unread":
      return { icon: EnvelopeSimpleOpen, title: "All caught up", body: "No unread mail in your inboxes." };
    case "starred":
      return { icon: Star, title: "No starred messages", body: "Press S on a message to keep it close." };
    case "drafts":
      return { icon: Tray, title: "No drafts", body: undefined };
    default:
      return { icon: Tray, title: "Nothing here", body: undefined };
  }
}

export function MessageList() {
  const m = useMail();
  const { list, view } = m;
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);

  // Measure the viewport. jsdom reports 0, so fall back to a sane number there.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setHeight(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [list.status]);

  const viewport = height || 640;
  const total = list.items.length * ROW_H;
  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - 6);
  const last = Math.min(list.items.length, Math.ceil((scrollTop + viewport) / ROW_H) + 6);

  // Infinite scroll via the cursor.
  useEffect(() => {
    if (list.status === "ready" && list.nextCursor && last >= list.items.length - 12) m.loadMore();
  }, [last, list.items.length, list.nextCursor, list.status, m]);

  // Reset scroll when the view changes.
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
    setScrollTop(0);
  }, [view]);

  // Keep the open row visible (keyboard navigation).
  useEffect(() => {
    const el = scroller.current;
    if (!el || !m.activeId) return;
    const i = list.items.findIndex((x) => x.id === m.activeId);
    if (i < 0) return;
    const top = i * ROW_H;
    const h = el.clientHeight || viewport;
    if (top < el.scrollTop) el.scrollTo({ top });
    else if (top + ROW_H > el.scrollTop + h) el.scrollTo({ top: top + ROW_H - h });
  }, [m.activeId, list.items, viewport]);

  const unified = view.kind === "search" || (view.kind === "mailbox" && view.mailbox.kind === "unified");
  const multiAccount = m.accounts.length > 1;

  const onOpen = useCallback(
    (e: React.MouseEvent, id: string) => {
      if (e.ctrlKey || e.metaKey) m.toggleSelect(id);
      else if (e.shiftKey) m.rangeSelect(id);
      else {
        if (m.selected.size) m.clearSelection();
        m.open(id);
      }
    },
    [m],
  );
  const onStar = useCallback((id: string) => m.toggleStar([id]), [m]);
  const onCheck = useCallback((id: string) => m.toggleSelect(id), [m]);

  const title = titleFor(view, m.folderById);
  const unreadHere = list.items.filter((i) => i.unread).length;
  const empty = emptyFor(view);
  const offline = !m.online || (view.kind === "mailbox" && view.mailbox.kind === "folder" && m.accountById(m.folderById(view.mailbox.folderId)?.accountId ?? "")?.status === "offline");

  return (
    <section aria-label="Messages" className="flex h-full min-h-0 flex-col bg-surface">
      {m.selected.size > 0 ? (
        <BulkBar />
      ) : (
        <header className="flex h-[52px] items-center justify-between px-4">
          <h1 className="min-w-0 truncate text-[17px] font-semibold tracking-tight">
            {title}
            {view.kind === "search" ? <span className="ml-2 font-normal text-fg-3">“{view.query}”</span> : null}
          </h1>
          <span className="shrink-0 font-mono text-[11px] text-fg-3" aria-live="polite">
            {list.status === "ready" ? (unreadHere ? `${unreadHere} unread` : `${list.items.length}${list.nextCursor ? "+" : ""}`) : ""}
          </span>
        </header>
      )}
      <SearchBox />
      {offline ? (
        <p role="status" className="mx-3 mb-2 flex items-center gap-2 rounded-[10px] border border-line bg-raised px-3 py-2 text-xs text-fg-2">
          <CloudSlash size={14} aria-hidden="true" className="shrink-0" />
          You are offline. Showing mail saved on this computer.
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1 border-t border-line">
        {list.status === "loading" ? (
          <div aria-busy="true" aria-label="Loading messages" className="overflow-hidden">
            {SKELETON_W.map((w, i) => (
              <div key={i} className="flex gap-3 border-b border-line px-4 py-3" style={{ height: ROW_H }}>
                <div className="mt-1.5 h-2 w-2 rounded-full bg-active" />
                <div className="flex-1 space-y-2.5 pt-1">
                  <div className="h-3 rounded bg-active" style={{ width: `${w}%`, opacity: 0.8 }} />
                  <div className="h-3 rounded bg-hover" style={{ width: `${w + 20 > 95 ? 92 : w + 20}%` }} />
                  <div className="h-2.5 rounded bg-hover" style={{ width: `${Math.max(30, w - 10)}%` }} />
                </div>
              </div>
            ))}
          </div>
        ) : list.status === "error" ? (
          <EmptyState icon={WarningCircle} title="Could not load messages" body={list.error ?? undefined} action={<Button onClick={m.reload}>Try again</Button>} />
        ) : list.items.length === 0 ? (
          <EmptyState icon={empty.icon} title={empty.title} body={empty.body} />
        ) : (
          <div
            ref={scroller}
            role="listbox"
            tabIndex={0}
            aria-label={`${title} messages`}
            aria-multiselectable="true"
            {...(m.activeId ? { "aria-activedescendant": `row-${m.activeId}` } : {})}
            onScroll={(e) => setScrollTop((e.target as HTMLElement).scrollTop)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                moveActive(m, 1);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                moveActive(m, -1);
              } else if (e.key === " " && m.activeId) {
                e.preventDefault();
                m.toggleSelect(m.activeId);
              }
            }}
            className="h-full overflow-y-auto overflow-x-hidden"
          >
            <div style={{ height: total + (list.loadingMore ? 44 : 0) }} className="relative">
              {list.items.slice(first, last).map((it, k) => {
                const folder = m.folderById(it.folderId);
                const acct = m.accountById(it.accountId);
                return (
                  <Row
                    key={it.id}
                    m={it}
                    top={(first + k) * ROW_H}
                    active={it.id === m.activeId}
                    selected={m.selected.has(it.id)}
                    anySelected={m.selected.size > 0}
                    color={unified && multiAccount ? (acct?.color ?? null) : null}
                    outgoing={folder?.role === "sent" || folder?.role === "drafts"}
                    onOpen={onOpen}
                    onCheck={onCheck}
                    onStar={onStar}
                  />
                );
              })}
              {list.loadingMore ? (
                <div className="absolute left-0 right-0 flex h-11 items-center justify-center gap-2 text-xs text-fg-3" style={{ top: total }}>
                  <Spinner size={13} /> Loading more
                </div>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

