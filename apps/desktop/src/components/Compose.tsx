import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  ArrowsIn,
  ArrowsOut,
  CheckCircle,
  LinkSimple,
  ListBullets,
  ListNumbers,
  PaperPlaneRight,
  Paperclip,
  TextB,
  TextItalic,
  TextUnderline,
  Trash,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { useMail } from "../state/mail";
import { errorMessage, errorTitle, ipc } from "../ipc/client";
import type { Address, Draft } from "../ipc/types";
import type { ComposeInit } from "../lib/reply";
import { isValidEmail } from "../lib/address";
import { basename, formatBytes } from "../lib/format";
import { pickFiles } from "../lib/files";
import { Button, ConfirmDialog, IconButton, Spinner } from "./ui";
import { RecipientField } from "./RecipientField";

/** Plain text of the editor DOM (block elements become line breaks). Used for the text/plain part. */
export function domToText(root: Node): string {
  let out = "";
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      out += n.textContent ?? "";
      return;
    }
    if (!(n instanceof HTMLElement)) return;
    if (n.tagName === "BR") {
      out += "\n";
      return;
    }
    const block = /^(DIV|P|LI|BLOCKQUOTE|UL|OL|H[1-6])$/.test(n.tagName);
    if (block && out && !out.endsWith("\n")) out += "\n";
    if (n.tagName === "LI") out += "• ";
    if (n.tagName === "BLOCKQUOTE") out += "> ";
    n.childNodes.forEach(walk);
    if (block && !out.endsWith("\n")) out += "\n";
  };
  root.childNodes.forEach(walk);
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Builds the starting content with DOM text nodes: quoted mail is untrusted and never goes through innerHTML. */
function fillEditor(el: HTMLElement, init: ComposeInit): void {
  el.replaceChildren();
  const line = (t: string) => {
    const d = document.createElement("div");
    if (t) d.textContent = t;
    else d.appendChild(document.createElement("br"));
    return d;
  };
  if (init.intro) init.intro.split("\n").forEach((l) => el.appendChild(line(l)));
  else el.appendChild(line(""));
  if (init.quote || init.quoteHeader) {
    el.appendChild(line(""));
    init.quoteHeader.split("\n").forEach((l) => el.appendChild(line(l)));
    if (init.mode === "forward") {
      el.appendChild(line(""));
      init.quote.split("\n").forEach((l) => el.appendChild(line(l)));
    } else {
      const bq = document.createElement("blockquote");
      init.quote.split("\n").forEach((l) => bq.appendChild(line(l)));
      el.appendChild(bq);
    }
  }
}

const hasContent = (to: Address[], cc: Address[], bcc: Address[], subject: string, text: string, files: number) =>
  to.length + cc.length + bcc.length > 0 || subject.trim() !== "" || text.trim() !== "" || files > 0;

function FormatButton({ icon, label, onRun, shortcut }: { icon: typeof TextB; label: string; onRun: () => void; shortcut?: string }) {
  return <IconButton icon={icon} label={label} {...(shortcut ? { shortcut } : {})} onMouseDown={(e) => e.preventDefault()} onClick={onRun} className="h-7 w-7" />;
}

export function Compose({ init }: { init: ComposeInit }) {
  const m = useMail();
  const [accountId, setAccountId] = useState(init.accountId);
  const [to, setTo] = useState<Address[]>(init.to);
  const [cc, setCc] = useState<Address[]>(init.cc);
  const [bcc, setBcc] = useState<Address[]>(init.bcc);
  const [showCc, setShowCc] = useState(init.cc.length > 0);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState(init.subject);
  const [files, setFiles] = useState<{ path: string }[]>(init.attachments);
  const [bodyVersion, setBodyVersion] = useState(0);
  const [draftId, setDraftId] = useState<string | undefined>(init.draftId);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<{ title: string; message: string } | null>(null);
  const [confirm, setConfirm] = useState<"subject" | "discard" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const editor = useRef<HTMLDivElement>(null);
  const range = useRef<Range | null>(null);
  const dirty = useRef(false);
  const saving = useRef<Promise<string | undefined> | null>(null);
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  const sendingRef = useRef(false);

  useEffect(() => {
    if (editor.current) fillEditor(editor.current, init);
    // Reply: caret at the top, above the quote. New message: recipients first.
    if (init.mode !== "new") {
      const el = editor.current;
      if (el) {
        el.focus();
        const r = document.createRange();
        r.setStart(el, 0);
        r.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(r);
      }
    }
    // Fill once per compose instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const buildDraft = useCallback((): Draft => {
    const el = editor.current;
    return {
      ...(draftIdRef.current ? { id: draftIdRef.current } : {}),
      accountId,
      to,
      cc,
      bcc,
      subject,
      html: el ? el.innerHTML : null,
      text: el ? domToText(el) : "",
      ...(init.inReplyTo ? { inReplyTo: init.inReplyTo } : {}),
      ...(init.forwardOf ? { forwardOf: init.forwardOf } : {}),
      attachments: [...init.kept.map((k) => ({ messageId: k.messageId, attachmentId: k.attachmentId })), ...files],
    };
  }, [accountId, to, cc, bcc, subject, files, init.inReplyTo, init.forwardOf, init.kept]);

  const save = useCallback(async (): Promise<string | undefined> => {
    if (saving.current) await saving.current.catch(() => undefined);
    const d = buildDraft();
    setSaveState("saving");
    const p = ipc.saveDraft({ draft: d }).then(
      (id) => {
        setDraftId(id);
        draftIdRef.current = id;
        dirty.current = false;
        setSaveState("saved");
        setSavedAt(new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }));
        return id;
      },
      (e: unknown) => {
        setSaveState("error");
        throw e;
      },
    );
    saving.current = p;
    try {
      return await p;
    } finally {
      saving.current = null;
    }
  }, [buildDraft]);

  // Autosave: 2.5s after the last change, never while sending.
  useEffect(() => {
    if (!dirty.current || sendingRef.current) return;
    const text = editor.current ? domToText(editor.current) : "";
    if (!hasContent(to, cc, bcc, subject, text, files.length)) return;
    const t = window.setTimeout(() => void save().catch(() => undefined), 2500);
    return () => window.clearTimeout(t);
  }, [to, cc, bcc, subject, files, bodyVersion, accountId, save]);

  const touch = () => {
    dirty.current = true;
  };

  const bodyText = () => (editor.current ? domToText(editor.current) : "");
  const invalid = [...to, ...cc, ...bcc].filter((a) => !isValidEmail(a.email));
  const recipients = to.length + cc.length + bcc.length;
  const canSend = recipients > 0 && invalid.length === 0 && !sending;

  const doSend = async () => {
    setConfirm(null);
    setSendError(null);
    setSending(true);
    sendingRef.current = true;
    try {
      if (saving.current) await saving.current.catch(() => undefined);
      await ipc.send({ draft: buildDraft() });
      m.closeCompose();
      m.toast("Message sent");
      void m.refreshFolders();
    } catch (e) {
      setSendError({ title: errorTitle(e), message: errorMessage(e) });
      setSending(false);
      sendingRef.current = false;
    }
  };

  const trySend = () => {
    if (!canSend) return;
    if (!subject.trim()) setConfirm("subject");
    else void doSend();
  };

  const close = async () => {
    if (sending) return;
    const text = bodyText();
    const untouchedReply = !dirty.current && !draftIdRef.current;
    if (untouchedReply || !hasContent(to, cc, bcc, subject, text, files.length)) {
      m.closeCompose();
      return;
    }
    if (dirty.current || !draftIdRef.current) {
      try {
        await save();
        m.toast("Draft saved");
      } catch (e) {
        m.toast(`Could not save the draft: ${errorMessage(e)}`, "error");
        return;
      }
    }
    m.closeCompose();
  };

  const discard = async () => {
    setConfirm(null);
    const id = draftIdRef.current;
    if (id) {
      try {
        await ipc.deleteDraft({ id });
        void m.refreshFolders();
      } catch (e) {
        m.toast(`Could not delete the draft: ${errorMessage(e)}`, "error");
      }
    }
    m.closeCompose();
  };

  const exec = (cmd: string, arg?: string) => {
    editor.current?.focus();
    document.execCommand(cmd, false, arg);
    touch();
    setBodyVersion((v) => v + 1);
  };

  const saveRange = () => {
    const sel = window.getSelection();
    range.current = sel && sel.rangeCount && editor.current?.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
  };
  const applyLink = () => {
    let url = linkUrl.trim();
    if (!url) return;
    if (!/^(https?:|mailto:)/i.test(url)) url = `https://${url}`;
    try {
      const u = new URL(url);
      if (!["http:", "https:", "mailto:"].includes(u.protocol)) return;
    } catch {
      return;
    }
    editor.current?.focus();
    const sel = window.getSelection();
    if (range.current && sel) {
      sel.removeAllRanges();
      sel.addRange(range.current);
    }
    document.execCommand("createLink", false, url);
    setLinkOpen(false);
    setLinkUrl("");
    touch();
    setBodyVersion((v) => v + 1);
  };

  const attach = async () => {
    try {
      const picked = await pickFiles();
      if (picked.length === 0) return;
      setFiles((cur) => [...cur, ...picked.filter((p) => !cur.some((c) => c.path === p)).map((path) => ({ path }))]);
      touch();
    } catch (e) {
      m.toast(`Could not attach: ${errorMessage(e)}`, "error");
    }
  };

  const title = init.mode === "reply" ? "Reply" : init.mode === "replyAll" ? "Reply all" : init.mode === "forward" ? "Forward" : "New message";

  const status =
    saveState === "saving" ? (
      <span className="flex items-center gap-1.5">
        <Spinner size={11} /> Saving
      </span>
    ) : saveState === "saved" ? (
      <span className="flex items-center gap-1.5">
        <CheckCircle size={12} aria-hidden="true" /> Draft saved {savedAt}
      </span>
    ) : saveState === "error" ? (
      <span className="text-danger">Draft not saved</span>
    ) : null;

  return (
    <motion.section
      role="dialog"
      aria-label={title}
      aria-modal="false"
      initial={{ opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 10 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !confirm) {
          e.stopPropagation();
          void close();
        } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          trySend();
        }
      }}
      className={`absolute z-30 flex flex-col overflow-hidden border border-line-strong bg-raised shadow-[0_30px_70px_-20px_#000d] ${
        expanded ? "inset-4 rounded-[14px]" : "bottom-0 right-5 h-[min(680px,calc(100%-24px))] w-[min(680px,calc(100%-24px))] rounded-t-[14px] max-sm:right-3"
      }`}
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line pl-4 pr-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        <span className="font-mono text-[11px] text-fg-3" role="status" aria-live="polite">
          {status}
        </span>
        <span className="ml-auto" />
        <IconButton icon={expanded ? ArrowsIn : ArrowsOut} label={expanded ? "Shrink" : "Expand"} onClick={() => setExpanded(!expanded)} />
        <IconButton icon={X} label="Close and save draft" onClick={() => void close()} />
      </header>

      <div className="flex min-h-10 items-center gap-2 border-b border-line px-4">
        <label htmlFor="compose-from" className="w-9 shrink-0 font-mono text-[11px] text-fg-3">
          From
        </label>
        <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: m.accountById(accountId)?.color }} />
        <select
          id="compose-from"
          value={accountId}
          onChange={(e) => {
            const next = e.target.value;
            const old = draftIdRef.current;
            if (old && next !== accountId) {
              void ipc.deleteDraft({ id: old }).catch(() => undefined);
              setDraftId(undefined);
              draftIdRef.current = undefined;
            }
            setAccountId(next);
            touch();
          }}
          className="h-8 min-w-0 flex-1 truncate bg-transparent text-sm text-fg outline-none"
        >
          {m.accounts.map((a) => (
            <option key={a.id} value={a.id} className="bg-raised">
              {a.displayName} &lt;{a.email}&gt;
            </option>
          ))}
        </select>
        <span className="flex gap-2 text-xs">
          {!showCc ? (
            <button type="button" className="text-fg-3 hover:text-fg" onClick={() => setShowCc(true)}>
              Cc
            </button>
          ) : null}
          {!showBcc ? (
            <button type="button" className="text-fg-3 hover:text-fg" onClick={() => setShowBcc(true)}>
              Bcc
            </button>
          ) : null}
        </span>
      </div>
      <RecipientField
        label="To"
        value={to}
        autoFocus={init.mode === "new" || init.mode === "forward"}
        onChange={(v) => {
          setTo(v);
          touch();
        }}
      />
      {showCc || cc.length > 0 ? (
        <RecipientField
          label="Cc"
          value={cc}
          onChange={(v) => {
            setCc(v);
            touch();
          }}
        />
      ) : null}
      {showBcc || bcc.length > 0 ? (
        <RecipientField
          label="Bcc"
          value={bcc}
          onChange={(v) => {
            setBcc(v);
            touch();
          }}
        />
      ) : null}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-4">
        <label htmlFor="compose-subject" className="w-9 shrink-0 font-mono text-[11px] text-fg-3">
          Subj
        </label>
        <input
          id="compose-subject"
          value={subject}
          onChange={(e) => {
            setSubject(e.target.value);
            touch();
          }}
          autoComplete="off"
          className="h-8 min-w-0 flex-1 bg-transparent text-sm font-medium text-fg outline-none"
        />
      </div>

      <div role="toolbar" aria-label="Formatting" className="flex h-9 shrink-0 items-center gap-0.5 border-b border-line px-3">
        <FormatButton icon={TextB} label="Bold" shortcut="Ctrl+B" onRun={() => exec("bold")} />
        <FormatButton icon={TextItalic} label="Italic" shortcut="Ctrl+I" onRun={() => exec("italic")} />
        <FormatButton icon={TextUnderline} label="Underline" shortcut="Ctrl+U" onRun={() => exec("underline")} />
        <span aria-hidden="true" className="mx-1 h-4 w-px bg-line" />
        <FormatButton icon={ListBullets} label="Bulleted list" onRun={() => exec("insertUnorderedList")} />
        <FormatButton icon={ListNumbers} label="Numbered list" onRun={() => exec("insertOrderedList")} />
        <IconButton
          icon={LinkSimple}
          label="Insert link"
          className="h-7 w-7"
          onMouseDown={(e) => {
            e.preventDefault();
            saveRange();
          }}
          onClick={() => setLinkOpen((o) => !o)}
        />
        {linkOpen ? (
          <form
            className="ml-2 flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              applyLink();
            }}
          >
            <input
              autoFocus
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              placeholder="https://"
              aria-label="Link address"
              className="h-7 w-52 rounded-[8px] border border-line-strong bg-surface px-2 text-xs outline-none focus:border-accent"
            />
            <Button size="sm" variant="primary" type="submit" className="!h-7">
              Add
            </Button>
          </form>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <div
          ref={editor}
          role="textbox"
          aria-multiline="true"
          aria-label="Message body"
          contentEditable
          suppressContentEditableWarning
          data-placeholder="Write your message"
          className="editor selectable"
          onInput={() => {
            touch();
            setBodyVersion((v) => v + 1);
          }}
          onPaste={(e) => {
            e.preventDefault();
            const t = e.clipboardData.getData("text/plain");
            if (t) document.execCommand("insertText", false, t);
          }}
        />
      </div>

      {files.length + init.kept.length > 0 ? (
        <ul aria-label="Attachments" className="flex max-h-[84px] shrink-0 flex-wrap gap-1.5 overflow-y-auto border-t border-line px-4 py-2">
          {init.kept.map((k) => (
            <li key={`${k.messageId}-${k.attachmentId}`} className="flex h-7 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-xs text-fg-2" title="Included from the original message">
              <Paperclip size={12} aria-hidden="true" className="text-fg-3" />
              <span className="max-w-[180px] truncate">{k.filename}</span>
              <span className="font-mono text-[10px] text-fg-3">{formatBytes(k.size)}</span>
            </li>
          ))}
          {files.map((f) => (
            <li key={f.path} className="flex h-7 items-center gap-1.5 rounded-full border border-line-strong bg-surface pl-2.5 pr-1 text-xs text-fg">
              <Paperclip size={12} aria-hidden="true" className="text-fg-3" />
              <span className="max-w-[180px] truncate" title={f.path}>
                {basename(f.path)}
              </span>
              <button
                type="button"
                aria-label={`Remove attachment ${basename(f.path)}`}
                onClick={() => {
                  setFiles(files.filter((x) => x !== f));
                  touch();
                }}
                className="grid h-5 w-5 place-items-center rounded-full text-fg-3 hover:bg-hover hover:text-fg"
              >
                <X size={11} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {sendError ? (
        <div role="alert" className="flex shrink-0 items-start gap-2.5 border-t border-danger/30 bg-danger/10 px-4 py-2.5 text-[13px]">
          <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
          <p className="min-w-0 flex-1 text-fg">
            <strong className="font-semibold">{sendError.title}.</strong> <span className="text-fg-2">{sendError.message} Your message is kept; try again.</span>
          </p>
        </div>
      ) : null}

      <footer className="relative flex h-14 shrink-0 items-center gap-2 border-t border-line px-3">
        {sending ? (
          <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[2px] overflow-hidden bg-active">
            <span className="indeterminate absolute inset-y-0 left-0 w-2/5 bg-accent" />
          </span>
        ) : null}
        <Button variant="primary" icon={PaperPlaneRight} busy={sending} disabled={!canSend} onClick={trySend}>
          {sending ? "Sending…" : sendError ? "Retry send" : "Send"}
        </Button>
        <Button variant="ghost" icon={Paperclip} onClick={() => void attach()} disabled={sending}>
          Attach
        </Button>
        <span className="hidden font-mono text-[11px] text-fg-3 sm:inline">Ctrl+Enter</span>
        <span className="ml-auto" />
        {recipients === 0 && !sending ? <span className="text-xs text-fg-3">Add a recipient to send</span> : null}
        <IconButton icon={Trash} label="Discard draft" disabled={sending} onClick={() => (hasContent(to, cc, bcc, subject, bodyText(), files.length) ? setConfirm("discard") : void discard())} />
      </footer>

      {confirm === "subject" ? (
        <ConfirmDialog title="Send without a subject?" body="This message has no subject line." confirmLabel="Send anyway" onCancel={() => setConfirm(null)} onConfirm={() => void doSend()} />
      ) : null}
      {confirm === "discard" ? (
        <ConfirmDialog title="Discard this message?" body="The draft and everything you wrote will be deleted." confirmLabel="Discard" onCancel={() => setConfirm(null)} onConfirm={() => void discard()} />
      ) : null}
    </motion.section>
  );
}
