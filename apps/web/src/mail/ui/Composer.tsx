import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { ClipboardEvent, DragEvent, KeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { DURATION, EASE_OUT } from "@pm/ui";
import {
  ArrowsInSimple,
  ArrowsOutSimple,
  Link as LinkIcon,
  ListBullets,
  ListNumbers,
  Paperclip,
  Quotes,
  ShieldWarning,
  TextB,
  TextItalic,
  TextUnderline,
  Trash,
  X,
  TextT,
  WarningCircle,
  ArrowClockwise,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { Button, Notice } from "../../components/ui";
import { formatBytes } from "../format";
import { parseRecipients } from "../compose/model";
import type { Recipient } from "../compose/model";
import type { Attachment, ComposerSession, ComposerState } from "../compose/session";
import type { Identity } from "../model";

// ---------------------------------------------------------------------------------------------------------------
// Recipient field

function RecipientField(p: {
  label: string;
  value: Recipient[];
  onChange: (v: Recipient[]) => void;
  inputRef?: React.Ref<HTMLInputElement>;
  trailing?: React.ReactNode;
}) {
  const [text, setText] = useState("");
  const id = useId();

  const commit = (raw: string) => {
    const parsed = parseRecipients(raw);
    if (parsed.length) p.onChange([...p.value, ...parsed.filter((r) => !p.value.some((v) => v.email.toLowerCase() === r.email.toLowerCase()))]);
    setText("");
  };

  return (
    <div className="flex min-h-10 items-start gap-2 border-b border-line px-4 py-1.5">
      <label htmlFor={id} className="w-12 shrink-0 pt-1 font-mono text-[0.6875rem] uppercase tracking-[0.04em] text-fg-3">
        {p.label}
      </label>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {p.value.map((r, i) => (
          <span
            key={`${r.email}-${i}`}
            title={r.valid ? r.email : `${r.raw} is not a valid address`}
            className={`inline-flex h-6 max-w-full items-center gap-1 rounded-full border pl-2.5 pr-0.5 text-xs ${
              r.valid ? "border-line-strong bg-hover text-fg" : "border-danger/60 bg-transparent text-danger"
            }`}
          >
            {!r.valid && <WarningCircle size={12} weight="bold" aria-hidden="true" />}
            <span className="truncate">{r.name && r.valid ? r.name : r.email}</span>
            <span className="sr-only">{r.valid ? "" : ", invalid address"}</span>
            <button
              type="button"
              aria-label={`Remove ${r.email}`}
              onClick={() => p.onChange(p.value.filter((_, j) => j !== i))}
              className="grid size-5 place-items-center rounded-sm text-fg-3 hover:bg-active hover:text-fg"
            >
              <X size={10} weight="bold" aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          id={id}
          ref={p.inputRef}
          value={text}
          type="text"
          inputMode="email"
          autoComplete="off"
          spellCheck={false}
          aria-label={p.label}
          onChange={(e) => {
            const v = e.target.value;
            if (/[,;]$/.test(v)) commit(v);
            else setText(v);
          }}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
            if ((e.key === "Enter" || e.key === " ") && text.trim() && (e.key === "Enter" || /@\S+$/.test(text))) {
              e.preventDefault();
              commit(text);
            } else if (e.key === "Backspace" && !text && p.value.length) {
              p.onChange(p.value.slice(0, -1));
            }
          }}
          onBlur={() => text.trim() && commit(text)}
          onPaste={(e: ClipboardEvent<HTMLInputElement>) => {
            const t = e.clipboardData.getData("text");
            if (/[,;\n]/.test(t)) {
              e.preventDefault();
              commit(text + t);
            }
          }}
          className="h-6 min-w-[8ch] flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-fg-off"
        />
      </div>
      {p.trailing}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Rich text editor: contenteditable with a handful of commands. Its markup is sanitized again when saved or sent.

function exec(cmd: string, value?: string) {
  // execCommand is deprecated but is the only dependency-free way to edit rich text; every browser still ships it.
  document.execCommand(cmd, false, value);
}

function ToolBtn(p: { label: string; icon: Icon; onClick: () => void }) {
  const Ic = p.icon;
  return (
    <button
      type="button"
      aria-label={p.label}
      title={p.label}
      onMouseDown={(e) => e.preventDefault()} // keep the selection in the editor
      onClick={p.onClick}
      className="grid size-8 place-items-center rounded-[10px] text-fg-2 hover:bg-hover hover:text-fg"
    >
      <Ic size={15} aria-hidden="true" />
    </button>
  );
}

function RichEditor({ html, onChange, editorRef }: { html: string; onChange: (html: string) => void; editorRef: React.RefObject<HTMLDivElement | null> }) {
  const savedRange = useRef<Range | null>(null);
  const [link, setLink] = useState<string | null>(null);

  useEffect(() => {
    if (editorRef.current) editorRef.current.innerHTML = html;
    // set once per mount: the element is the source of truth while typing
  }, []);

  const emit = () => onChange(editorRef.current?.innerHTML ?? "");

  const applyLink = () => {
    const url = (link ?? "").trim();
    const sel = window.getSelection();
    if (savedRange.current && sel) {
      sel.removeAllRanges();
      sel.addRange(savedRange.current);
    }
    if (/^(https?:\/\/|mailto:)/i.test(url)) {
      editorRef.current?.focus();
      exec("createLink", url);
      emit();
    }
    setLink(null);
    editorRef.current?.focus();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div role="toolbar" aria-label="Formatting" className="flex shrink-0 items-center gap-0.5 border-b border-line px-2 py-1">
        <ToolBtn label="Bold" icon={TextB} onClick={() => { exec("bold"); emit(); }} />
        <ToolBtn label="Italic" icon={TextItalic} onClick={() => { exec("italic"); emit(); }} />
        <ToolBtn label="Underline" icon={TextUnderline} onClick={() => { exec("underline"); emit(); }} />
        <span aria-hidden="true" className="mx-1 h-4 w-px bg-line" />
        <ToolBtn label="Bulleted list" icon={ListBullets} onClick={() => { exec("insertUnorderedList"); emit(); }} />
        <ToolBtn label="Numbered list" icon={ListNumbers} onClick={() => { exec("insertOrderedList"); emit(); }} />
        <ToolBtn label="Quote" icon={Quotes} onClick={() => { exec("formatBlock", "blockquote"); emit(); }} />
        <ToolBtn
          label="Link"
          icon={LinkIcon}
          onClick={() => {
            const sel = window.getSelection();
            savedRange.current = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
            setLink("https://");
          }}
        />
        <ToolBtn label="Clear formatting" icon={TextT} onClick={() => { exec("removeFormat"); emit(); }} />
      </div>
      {link !== null && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5">
          <label htmlFor="link-url" className="text-xs text-fg-3">
            Link address
          </label>
          <input
            id="link-url"
            autoFocus
            value={link}
            onChange={(e) => setLink(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyLink();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setLink(null);
                editorRef.current?.focus();
              }
            }}
            className="h-6 min-w-0 flex-1 rounded-sm border border-line-strong bg-app px-2 text-xs text-fg"
          />
          <Button className="h-6 px-2 text-xs" onClick={applyLink}>
            Apply
          </Button>
        </div>
      )}
      <div
        ref={editorRef}
        role="textbox"
        aria-multiline="true"
        aria-label="Message body"
        contentEditable
        suppressContentEditableWarning
        spellCheck
        onInput={emit}
        onPaste={(e) => {
          e.preventDefault(); // paste as plain text: no foreign markup enters the editor
          const t = e.clipboardData.getData("text/plain");
          if (t) {
            exec("insertText", t);
            emit();
          }
        }}
        className="composer-body min-h-[8rem] flex-1 overflow-y-auto px-4 py-3 text-[0.9375rem] leading-[1.65] text-fg outline-none [&_blockquote]:my-1 [&_blockquote]:border-l-2 [&_blockquote]:border-line-strong [&_blockquote]:pl-3 [&_blockquote]:text-fg-2 [&_a]:text-fg [&_a]:underline [&_ol]:ml-5 [&_ol]:list-decimal [&_ul]:ml-5 [&_ul]:list-disc"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Attachments

function AttachmentRow({ a, session }: { a: Attachment; session: ComposerSession }) {
  return (
    <li className="flex items-center gap-2 rounded-full border border-line-strong bg-hover px-3 py-1 text-xs">
      <Paperclip size={12} aria-hidden="true" className="shrink-0 text-fg-3" />
      <span className="min-w-0 max-w-[14rem] truncate text-fg">{a.name}</span>
      <span className="shrink-0 font-mono text-[0.6875rem] text-fg-3">{formatBytes(a.size)}</span>
      {a.status === "uploading" && (
        <span
          role="progressbar"
          aria-label={`Uploading ${a.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(a.progress * 100)}
          className="h-1 w-16 shrink-0 overflow-hidden rounded-full bg-active"
        >
          <span className="block h-full bg-accent transition-[width] duration-100" style={{ width: `${Math.round(a.progress * 100)}%` }} />
        </span>
      )}
      {a.status === "error" && (
        <>
          <span role="alert" className="shrink-0 text-danger">
            {a.error ?? "Failed"}
          </span>
          {a.file && a.size <= 25 * 1024 * 1024 && (
            <button type="button" aria-label={`Retry ${a.name}`} onClick={() => session.retryAttachment(a.id)} className="grid size-5 place-items-center rounded-sm text-fg-2 hover:bg-hover">
              <ArrowClockwise size={12} aria-hidden="true" />
            </button>
          )}
        </>
      )}
      <button type="button" aria-label={`Remove ${a.name}`} onClick={() => session.removeAttachment(a.id)} className="grid size-5 place-items-center rounded-sm text-fg-3 hover:bg-hover hover:text-fg">
        <X size={10} weight="bold" aria-hidden="true" />
      </button>
    </li>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Composer panel

export interface ComposerProps {
  session: ComposerSession;
  identities: readonly Identity[];
  mobile: boolean;
  /** Focus the body (reply) or the To field (new message). */
  focus: "to" | "body";
  onClose: () => void;
  onDiscard: () => void;
}

const SIZE = { w: { min: 400, def: 580 }, h: { min: 360, def: 600 } } as const;

function statusText(s: ComposerState): { text: string; tone: "muted" | "error" } {
  if (s.send === "sending") return { text: "Sending…", tone: "muted" };
  if (s.send === "sent") return { text: "Sent", tone: "muted" };
  if (s.save === "saving") return { text: "Saving draft…", tone: "muted" };
  if (s.save === "error") return { text: `Draft not saved: ${s.saveError ?? "error"}`, tone: "error" };
  if (s.save === "dirty") return { text: "Unsaved changes", tone: "muted" };
  if (s.save === "saved") return { text: "Draft saved on the server", tone: "muted" };
  return { text: "", tone: "muted" };
}

export function Composer({ session, identities, mobile, focus, onClose, onDiscard }: ComposerProps) {
  const s = useSyncExternalStore(session.subscribe, session.getState);
  const toRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [showCc, setShowCc] = useState(s.cc.length > 0);
  const [showBcc, setShowBcc] = useState(s.bcc.length > 0);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: SIZE.w.def, h: SIZE.h.def });
  const [expanded, setExpanded] = useState(false);
  const [confirmNoSubject, setConfirmNoSubject] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const opener = useRef<Element | null>(null);
  const drag = useRef<{ x: number; y: number; w: number; h: number } | null>(null);

  useEffect(() => {
    opener.current = document.activeElement;
    const t = setTimeout(() => (focus === "body" ? (bodyRef.current ?? textRef.current)?.focus() : toRef.current?.focus()), 0);
    return () => {
      clearTimeout(t);
      if (opener.current instanceof HTMLElement && document.contains(opener.current)) opener.current.focus();
    };
  }, [focus]);

  const sending = s.send === "sending";
  const sent = s.send === "sent";
  const locked = sending || sent;
  const uploading = s.attachments.some((a) => a.status === "uploading");

  const trySend = useCallback(async () => {
    if (locked) return;
    if (!s.subject.trim() && !confirmNoSubject) {
      setConfirmNoSubject(true);
      return;
    }
    setConfirmNoSubject(false);
    const ok = await session.send();
    if (ok) setTimeout(onClose, 450); // leave the "Sent" state visible for a moment
  }, [locked, s.subject, confirmNoSubject, session, onClose]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && !e.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void trySend();
    }
  };

  // Resize: top-left corner handle (pointer) and keyboard (arrows) on the same separator.
  const clampSize = (w: number, h: number) => ({
    w: Math.max(SIZE.w.min, Math.min(w, window.innerWidth - 32)),
    h: Math.max(SIZE.h.min, Math.min(h, window.innerHeight - 48)),
  });
  const onHandleDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, w: size.w, h: size.h };
  };
  const onHandleMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d) setSize(clampSize(d.w + (d.x - e.clientX), d.h + (d.y - e.clientY)));
  };
  const onHandleKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    const map: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    const d = map[e.key];
    if (d) {
      e.preventDefault();
      setSize(clampSize(size.w + d[0], size.h + d[1]));
    } else if (e.key === "Enter") {
      e.preventDefault();
      setSize({ w: SIZE.w.def, h: SIZE.h.def });
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files.length) session.addFiles(Array.from(e.dataTransfer.files));
  };

  const status = statusText(s);
  const accountIdentities = identities;

  const frameCls = mobile
    ? "fixed inset-0 z-40 flex flex-col bg-raised"
    : expanded
      ? "fixed inset-x-6 bottom-6 top-6 z-40 mx-auto flex max-w-[56rem] flex-col rounded-[18px] border border-line-strong bg-raised shadow-[0_40px_100px_-20px_#000]"
      : "fixed bottom-0 right-6 z-40 flex flex-col rounded-t-[18px] border border-b-0 border-line-strong bg-raised shadow-[0_-20px_80px_-20px_#000]";

  return (
    <motion.div
      role="dialog"
      aria-label="Message composer"
      aria-modal="false"
      onKeyDown={onKeyDown}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragOver(false);
      }}
      onDrop={onDrop}
      initial={{ opacity: 0, y: mobile ? 16 : 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: DURATION.base, ease: EASE_OUT }}
      {...(!mobile && !expanded ? { style: { width: size.w, height: size.h, maxHeight: "calc(100dvh - 24px)", maxWidth: "calc(100vw - 32px)" } } : {})}
      className={frameCls}
    >
      {!mobile && !expanded && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize composer"
          aria-valuenow={size.w}
          tabIndex={0}
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={() => (drag.current = null)}
          onPointerCancel={() => (drag.current = null)}
          onKeyDown={onHandleKey}
          onDoubleClick={() => setSize({ w: SIZE.w.def, h: SIZE.h.def })}
          className="absolute -left-1 -top-1 z-10 size-3 cursor-nwse-resize touch-none rounded-full outline-none hover:bg-line-strong focus-visible:bg-ring"
        />
      )}

      {sending && (
        <div role="progressbar" aria-label="Sending" className="absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-active">
          <motion.div
            className="h-full w-1/3 bg-accent"
            animate={{ x: ["-100%", "300%"] }}
            transition={{ duration: 1.1, ease: "linear", repeat: Infinity }}
          />
        </div>
      )}

      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-line pl-4 pr-2">
        <h2 className="m-0 min-w-0 flex-1 truncate text-[0.9375rem] font-semibold tracking-tight">
          {s.subject.trim() || "New message"}
        </h2>
        {!mobile && (
          <button
            type="button"
            aria-label={expanded ? "Restore size" : "Expand"}
            onClick={() => setExpanded((v) => !v)}
            className="grid size-8 place-items-center rounded-[10px] text-fg-2 hover:bg-hover hover:text-fg"
          >
            {expanded ? <ArrowsInSimple size={14} aria-hidden="true" /> : <ArrowsOutSimple size={14} aria-hidden="true" />}
          </button>
        )}
        <button
          type="button"
          aria-label="Close and keep draft"
          title="Close (the draft is kept)"
          onClick={onClose}
          className="grid size-8 place-items-center rounded-[10px] text-fg-2 hover:bg-hover hover:text-fg"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:overflow-hidden">
        <div className="flex min-h-10 items-center gap-2 border-b border-line px-4">
          <label htmlFor="composer-from" className="w-12 shrink-0 font-mono text-[0.6875rem] uppercase tracking-[0.04em] text-fg-3">
            From
          </label>
          <select
            id="composer-from"
            value={s.identityId}
            disabled={locked}
            onChange={(e) => session.update({ identityId: e.target.value })}
            className="h-7 min-w-0 flex-1 truncate bg-transparent text-sm text-fg outline-none"
          >
            {accountIdentities.map((i) => (
              <option key={i.id} value={i.id} className="bg-surface">
                {i.name && i.name !== i.email ? `${i.name} <${i.email}>` : i.email}
              </option>
            ))}
          </select>
        </div>
        <RecipientField
          label="To"
          value={s.to}
          onChange={(v) => session.update({ to: v })}
          inputRef={toRef}
          trailing={
            <span className="flex shrink-0 gap-2 pt-1 text-xs">
              {!showCc && (
                <button type="button" onClick={() => setShowCc(true)} className="text-fg-3 hover:text-fg">
                  Cc
                </button>
              )}
              {!showBcc && (
                <button type="button" onClick={() => setShowBcc(true)} className="text-fg-3 hover:text-fg">
                  Bcc
                </button>
              )}
            </span>
          }
        />
        {showCc && <RecipientField label="Cc" value={s.cc} onChange={(v) => session.update({ cc: v })} />}
        {showBcc && <RecipientField label="Bcc" value={s.bcc} onChange={(v) => session.update({ bcc: v })} />}
        <div className="flex min-h-10 items-center gap-2 border-b border-line px-4">
          <label htmlFor="composer-subject" className="w-12 shrink-0 font-mono text-[0.6875rem] uppercase tracking-[0.04em] text-fg-3">
            Subject
          </label>
          <input
            id="composer-subject"
            value={s.subject}
            disabled={locked}
            onChange={(e) => {
              setConfirmNoSubject(false);
              session.update({ subject: e.target.value });
            }}
            className="h-8 min-w-0 flex-1 bg-transparent text-sm text-fg outline-none"
          />
        </div>

        {s.mode === "rich" ? (
          <RichEditor key={`rich-${s.accountId}`} html={s.body} editorRef={bodyRef} onChange={(html) => session.update({ body: html })} />
        ) : (
          <textarea
            ref={textRef}
            aria-label="Message body"
            value={s.body}
            disabled={locked}
            onChange={(e) => session.update({ body: e.target.value })}
            className="min-h-[10rem] flex-1 resize-none bg-transparent px-3 py-2 font-mono text-sm leading-relaxed text-fg outline-none"
          />
        )}

        {s.attachments.length > 0 && (
          <ul aria-label="Attachments" className="m-0 flex shrink-0 list-none flex-wrap gap-1.5 border-t border-line p-2">
            {s.attachments.map((a) => (
              <AttachmentRow key={a.id} a={a} session={session} />
            ))}
          </ul>
        )}
      </div>

      <div className="shrink-0 border-t border-line">
        <div aria-live="polite" className="empty:hidden">
          {s.info && <p className="m-0 px-3 pt-2 text-xs text-fg-2">{s.info}</p>}
          {s.send === "error" && s.sendError && (
            <div className="px-3 pt-2">
              <Notice>{s.sendError}</Notice>
            </div>
          )}
          {confirmNoSubject && (
            <div className="px-3 pt-2">
              <Notice tone="info">This message has no subject. Press Send again to send it anyway.</Notice>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-4 py-3">
          <Button variant="primary" busy={sending} disabled={sent || uploading} onClick={() => void trySend()} aria-keyshortcuts="Control+Enter">
            {sending ? "Sending…" : sent ? "Sent" : confirmNoSubject ? "Send anyway" : "Send"}
          </Button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            aria-hidden="true"
            tabIndex={-1}
            onChange={(e) => {
              if (e.target.files?.length) session.addFiles(Array.from(e.target.files));
              e.target.value = "";
            }}
          />
          <button
            type="button"
            aria-label="Attach files"
            title="Attach files (25 MiB each)"
            disabled={locked}
            onClick={() => fileRef.current?.click()}
            className="grid size-9 place-items-center rounded-[10px] text-fg-2 hover:bg-hover hover:text-fg disabled:text-fg-off"
          >
            <Paperclip size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-pressed={s.mode === "plain"}
            disabled={locked}
            onClick={() => session.setMode(s.mode === "rich" ? "plain" : "rich")}
            title={s.mode === "rich" ? "Switch to plain text (formatting is removed)" : "Switch to rich text"}
            className="h-8 rounded-full border border-line px-3 text-xs text-fg-2 hover:bg-hover hover:text-fg disabled:text-fg-off"
          >
            {s.mode === "rich" ? "Plain text" : "Rich text"}
          </button>
          <span
            className="inline-flex h-6 items-center gap-1 rounded-sm border border-sec-transport/40 bg-sec-transport-bg px-1.5 text-xs text-sec-transport"
            title="Standard email: not end-to-end encrypted. The mail server can read it. Drafts are stored on the server in plaintext."
          >
            <ShieldWarning size={12} weight="bold" aria-hidden="true" />
            Transport only
          </span>
          <span className={`ml-auto min-w-0 truncate text-xs ${status.tone === "error" ? "text-danger" : "text-fg-3"}`} role="status">
            {status.text}
          </span>
          {confirmDiscard ? (
            <span className="flex items-center gap-1">
              <Button variant="danger" className="h-7" onClick={onDiscard}>
                Discard draft
              </Button>
              <Button variant="ghost" className="h-7" onClick={() => setConfirmDiscard(false)}>
                Keep
              </Button>
            </span>
          ) : (
            <button
              type="button"
              aria-label="Discard draft"
              title="Discard draft"
              disabled={locked}
              onClick={() => (session.isEmpty() ? onDiscard() : setConfirmDiscard(true))}
              className="grid size-9 place-items-center rounded-[10px] text-fg-2 hover:bg-hover hover:text-danger disabled:text-fg-off"
            >
              <Trash size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <AnimatePresence>
        {dragOver && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: DURATION.fast }}
            className="pointer-events-none absolute inset-0 z-20 grid place-items-center border-2 border-dashed border-accent bg-surface/90 text-sm text-fg"
          >
            Drop files to attach
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
