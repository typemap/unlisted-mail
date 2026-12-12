import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowBendUpLeft,
  ArrowBendDoubleUpLeft,
  ArrowBendUpRight,
  ArrowLeft,
  Archive,
  DownloadSimple,
  EnvelopeOpen,
  EnvelopeSimple,
  File as FileIcon,
  FileImage,
  FilePdf,
  ImageBroken,
  Paperclip,
  Star,
  Trash,
  WarningCircle,
} from "@phosphor-icons/react";
import { useMail } from "../state/mail";
import { errorMessage, ipc } from "../ipc/client";
import type { Attachment, MessageDetail, MessageSummary } from "../ipc/types";
import { addressList, displayName, formatBytes, fullTime, initials, plural } from "../lib/format";
import { bodyText } from "../lib/reply";
import { pickSavePath } from "../lib/files";
import { usePrefs } from "../lib/prefs";
import { Button, EmptyState, IconButton, Spinner } from "./ui";
import { MessageFrame } from "./MessageFrame";

type State = { status: "idle" } | { status: "loading" } | { status: "error"; error: string } | { status: "ready"; detail: MessageDetail };

function attIcon(a: Attachment) {
  if (a.mimeType.startsWith("image/")) return FileImage;
  if (a.mimeType === "application/pdf") return FilePdf;
  return FileIcon;
}

function AttachmentChip({ messageId, a }: { messageId: string; a: Attachment }) {
  const m = useMail();
  const [busy, setBusy] = useState<"open" | "save" | null>(null);
  const Ic = attIcon(a);
  const open = async () => {
    setBusy("open");
    try {
      await ipc.openAttachment({ messageId, attachmentId: a.id });
    } catch (e) {
      m.toast(`Could not open ${a.filename}: ${errorMessage(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  const save = async () => {
    setBusy("save");
    try {
      const path = await pickSavePath(a.filename);
      if (!path) return;
      await ipc.saveAttachment({ messageId, attachmentId: a.id, path });
      m.toast(`Saved ${a.filename}`);
    } catch (e) {
      m.toast(`Could not save ${a.filename}: ${errorMessage(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  return (
    <li className="flex h-10 items-center gap-2 rounded-[10px] border border-line bg-surface pl-2.5 pr-1">
      <Ic size={18} aria-hidden="true" className="shrink-0 text-fg-2" />
      <span className="max-w-[200px] truncate text-[13px] text-fg" title={a.filename}>
        {a.filename}
      </span>
      <span className="font-mono text-[11px] text-fg-3">{formatBytes(a.size)}</span>
      <button
        type="button"
        onClick={() => void open()}
        disabled={busy !== null}
        aria-label={`Open ${a.filename}`}
        className="ml-1 h-7 rounded-[7px] px-2 text-xs text-fg-2 hover:bg-hover hover:text-fg disabled:text-fg-off"
      >
        {busy === "open" ? <Spinner size={12} /> : "Open"}
      </button>
      <button
        type="button"
        onClick={() => void save()}
        disabled={busy !== null}
        aria-label={`Save ${a.filename}`}
        title="Save as…"
        className="grid h-7 w-7 place-items-center rounded-[7px] text-fg-2 hover:bg-hover hover:text-fg disabled:text-fg-off"
      >
        {busy === "save" ? <Spinner size={12} /> : <DownloadSimple size={14} aria-hidden="true" />}
      </button>
    </li>
  );
}

function Recipients({ d }: { d: MessageDetail }) {
  const [open, setOpen] = useState(false);
  const to = d.to.map((a) => displayName(a));
  const summary = to.length <= 2 ? to.join(", ") : `${to.slice(0, 2).join(", ")} +${to.length - 2}`;
  return (
    <div className="text-xs text-fg-3">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="rounded-[6px] hover:text-fg-2">
        to {summary || "(undisclosed recipients)"}
        {d.cc.length ? `, cc ${plural(d.cc.length, "other")}` : ""} <span className="underline-offset-2 hover:underline">{open ? "hide" : "details"}</span>
      </button>
      {open ? (
        <dl className="selectable mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-[11px] text-fg-2">
          <dt className="text-fg-3">from</dt>
          <dd>{addressList(d.from)}</dd>
          <dt className="text-fg-3">to</dt>
          <dd>{addressList(d.to)}</dd>
          {d.cc.length ? (
            <>
              <dt className="text-fg-3">cc</dt>
              <dd>{addressList(d.cc)}</dd>
            </>
          ) : null}
          {d.bcc.length ? (
            <>
              <dt className="text-fg-3">bcc</dt>
              <dd>{addressList(d.bcc)}</dd>
            </>
          ) : null}
          <dt className="text-fg-3">date</dt>
          <dd>{fullTime(d.date)}</dd>
        </dl>
      ) : null}
    </div>
  );
}

export function ReadingPane({ onBack }: { onBack?: (() => void) | undefined }) {
  const m = useMail();
  const prefs = usePrefs();
  const id = m.activeId;
  const [state, setState] = useState<State>({ status: "idle" });
  const [loadingRemote, setLoadingRemote] = useState(false);
  const reqRef = useRef(0);
  const bodyRef = useRef<HTMLDivElement>(null);

  const fetchIt = useCallback(
    async (mid: string) => {
      const req = ++reqRef.current;
      setState({ status: "loading" });
      try {
        let detail = await ipc.getMessage({ id: mid });
        if (prefs.remoteImages && detail.remoteContentBlocked > 0) {
          detail = await ipc.loadRemoteContent({ id: mid });
        }
        if (req === reqRef.current) setState({ status: "ready", detail });
      } catch (e) {
        if (req === reqRef.current) setState({ status: "error", error: errorMessage(e) });
      }
    },
    [prefs.remoteImages],
  );

  useEffect(() => {
    if (!id) {
      reqRef.current++;
      setState({ status: "idle" });
      return;
    }
    void fetchIt(id);
  }, [id, fetchIt]);

  // Conversation: oldest first, from the engine (the loaded list only holds one mailbox).
  const [thread, setThread] = useState<MessageSummary[]>([]);
  const threadId = state.status === "ready" ? state.detail.threadId : null;
  useEffect(() => {
    setThread([]);
    if (!threadId) return;
    let dead = false;
    ipc.listThread({ threadId }).then(
      (t) => !dead && setThread(t),
      () => undefined, // the strip is optional; the message itself is already shown
    );
    return () => {
      dead = true;
    };
  }, [threadId]);

  // Keyboard shortcuts r / a / f (see useShortcuts) arrive as a DOM event because only this pane holds the loaded body.
  useEffect(() => {
    const on = (e: Event) => {
      if (state.status === "ready") m.reply((e as CustomEvent<"reply" | "replyAll" | "forward">).detail, state.detail);
    };
    window.addEventListener("unlisted:reply", on);
    return () => window.removeEventListener("unlisted:reply", on);
  }, [state, m]);

  if (!id || state.status === "idle") {
    return (
      <EmptyState
        icon={EnvelopeOpen}
        title="No message selected"
        body={
          <>
            Pick a message from the list. Press <kbd className="font-mono text-fg">?</kbd> for keyboard shortcuts.
          </>
        }
      />
    );
  }
  if (state.status === "loading") {
    return (
      <div className="grid h-full place-items-center" aria-busy="true">
        <span className="flex items-center gap-2 text-sm text-fg-3">
          <Spinner /> Opening message
        </span>
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <EmptyState
        icon={WarningCircle}
        title="Could not open this message"
        body={state.error}
        action={
          <div className="flex gap-2">
            {onBack ? <Button onClick={onBack}>Back</Button> : null}
            <Button onClick={() => void fetchIt(id)}>Try again</Button>
          </div>
        }
      />
    );
  }

  const { detail: d } = state;
  const row = m.list.items.find((x) => x.id === d.id);
  const starred = row?.starred ?? d.starred;
  const acct = m.accountById(d.accountId);
  const files = d.attachments.filter((a) => !a.inline);
  const others = thread.filter((x) => x.id !== d.id);
  const sender = d.from[0];
  const text = bodyText(d);

  const loadRemote = async () => {
    setLoadingRemote(true);
    try {
      const next = await ipc.loadRemoteContent({ id: d.id });
      setState({ status: "ready", detail: next });
    } catch (e) {
      m.toast(`Could not load images: ${errorMessage(e)}`, "error");
    } finally {
      setLoadingRemote(false);
    }
  };

  return (
    <article aria-label={d.subject || "Message"} className="flex h-full min-h-0 flex-col">
      <div role="toolbar" aria-label="Message actions" className="flex h-[52px] shrink-0 items-center gap-0.5 border-b border-line px-3">
        {onBack ? <IconButton icon={ArrowLeft} label="Back to list" onClick={onBack} /> : null}
        <IconButton icon={ArrowBendUpLeft} label="Reply" shortcut="R" onClick={() => m.reply("reply", d)} />
        <IconButton icon={ArrowBendDoubleUpLeft} label="Reply all" shortcut="A" onClick={() => m.reply("replyAll", d)} />
        <IconButton icon={ArrowBendUpRight} label="Forward" shortcut="F" onClick={() => m.reply("forward", d)} />
        <span aria-hidden="true" className="mx-1.5 h-5 w-px bg-line" />
        <IconButton icon={Archive} label="Archive" shortcut="E" onClick={() => m.archive([d.id])} />
        <IconButton icon={Trash} label="Delete" shortcut="#" onClick={() => m.remove([d.id])} />
        <IconButton icon={Star} label={starred ? "Remove star" : "Add star"} shortcut="S" active={starred} weight={starred ? "fill" : "regular"} onClick={() => m.toggleStar([d.id])} />
        <IconButton icon={EnvelopeSimple} label="Mark as unread" shortcut="U" onClick={() => m.setUnread(true, [d.id])} />
        <span className="ml-auto hidden items-center gap-2 pr-1 text-xs text-fg-3 md:flex">
          <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: acct?.color }} />
          <span className="max-w-[220px] truncate">{acct?.email}</span>
        </span>
      </div>

      <header className="selectable shrink-0 px-6 pb-3 pt-5">
        <h1 className="text-xl font-semibold leading-tight tracking-tight text-fg">{d.subject || "(no subject)"}</h1>
        <div className="mt-4 flex items-start gap-3">
          <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-line-strong bg-raised font-mono text-xs text-fg-2">
            {initials(sender)}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="truncate text-sm font-semibold text-fg">{displayName(sender)}</span>
              {sender?.name ? <span className="truncate font-mono text-[11px] text-fg-3">{sender.email}</span> : null}
            </div>
            <Recipients d={d} />
          </div>
          <time dateTime={d.date} className="shrink-0 pt-0.5 font-mono text-[11px] text-fg-3">
            {fullTime(d.date)}
          </time>
        </div>
        {others.length > 0 ? (
          <nav aria-label="Other messages in this conversation" className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="mr-1 font-mono text-[11px] text-fg-3">Conversation · {others.length + 1}</span>
            {others.slice(0, 5).map((t) => (
              <button key={t.id} type="button" onClick={() => m.open(t.id)} className="max-w-[200px] truncate rounded-full border border-line px-2.5 py-1 text-xs text-fg-2 hover:bg-hover hover:text-fg">
                {displayName(t.from[0])}
              </button>
            ))}
          </nav>
        ) : null}
        {files.length > 0 ? (
          <div className="mt-4">
            <h2 className="mb-2 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.08em] text-fg-3">
              <Paperclip size={12} aria-hidden="true" /> {plural(files.length, "attachment")}
            </h2>
            <ul className="flex flex-wrap gap-2">
              {files.map((a) => (
                <AttachmentChip key={a.id} messageId={d.id} a={a} />
              ))}
            </ul>
          </div>
        ) : null}
      </header>

      {d.remoteContentBlocked > 0 && !d.remoteContentAllowed ? (
        <div role="region" aria-label="Remote images" className="mx-6 mb-3 flex shrink-0 items-center gap-3 rounded-[10px] border border-line bg-raised px-3.5 py-2.5">
          <ImageBroken size={18} aria-hidden="true" className="shrink-0 text-fg-2" />
          <p className="min-w-0 flex-1 text-[13px] text-fg-2">
            Remote images are blocked. Loading them tells the sender you opened this message.
          </p>
          <Button size="sm" variant="outline" busy={loadingRemote} onClick={() => void loadRemote()}>
            Load remote images ({d.remoteContentBlocked})
          </Button>
        </div>
      ) : null}

      <div ref={bodyRef} className="min-h-0 flex-1 px-4 pb-4">
        {d.html ? (
          <MessageFrame html={d.html} allowRemoteImages={d.remoteContentAllowed} title={`Message body: ${d.subject}`} onLink={m.requestLink} />
        ) : (
          <div className="selectable h-full overflow-auto rounded-[12px] border border-line bg-surface px-5 py-4">
            {text ? <pre className="whitespace-pre-wrap break-words font-sans text-[15px] leading-relaxed text-fg">{text}</pre> : <p className="text-sm text-fg-3">This message has no text content.</p>}
          </div>
        )}
      </div>
    </article>
  );
}
