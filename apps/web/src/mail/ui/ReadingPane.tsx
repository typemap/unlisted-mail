import { Fragment, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Archive,
  ArrowBendUpLeft,
  ArrowBendDoubleUpLeft,
  ArrowBendUpRight,
  CaretLeft,
  CaretRight,
  DownloadSimple,
  EnvelopeSimple,
  EnvelopeSimpleOpen,
  File as FileIcon,
  LockKey,
  Question,
  ShieldWarning,
  Star,
  Trash,
  Warning,
  Check,
  X as XIcon,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { Button, Notice, Spinner } from "../../components/ui";
import { addressLabel, formatAddress } from "../detail";
import type { AttachmentInfo, MailDetail } from "../detail";
import { formatBytes, formatFullDate, formatListTime } from "../format";
import { downloadUrl } from "../jmap/client";
import { useInlineImages } from "../inline";
import { isStarred, isUnread } from "../model";
import type { MailSummary } from "../model";
import { htmlToText, interstitialHref, linkifyText } from "../sanitize";
import { deriveSecurityState, parseAuthenticationResults, phishingHints } from "../security";
import type { AuthVerdict, SecurityState } from "../security";
import type { MailStore } from "../store";
import { MessageFrame, useFrameContent } from "./MessageFrame";

export type ReplyMode = "reply" | "replyAll" | "forward";

export interface ReadingPaneProps {
  store: MailStore;
  summary: MailSummary | null;
  /** Several rows selected: show a summary instead of a message. */
  multiCount: number;
  isDraftView: boolean;
  onBack?: (() => void) | undefined;
  onReply: (mode: ReplyMode, detail: MailDetail) => void;
  onEditDraft: (summary: MailSummary) => void;
  onToggleStar: () => void;
  onToggleRead: () => void;
  onArchive: () => void;
  onTrash: () => void;
  onOpenThreadMessage: (s: MailSummary) => void;
  /** Where the pane's focusable region lives (Enter in the list moves focus here). */
  paneRef: React.RefObject<HTMLElement | null>;
}

type DetailState = { key: string; status: "loading" | "ready" | "error"; detail?: MailDetail; error?: string };

function useDetail(store: MailStore, key: string | null): DetailState | null {
  const [state, setState] = useState<DetailState | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    store.loadDetail(key).then(
      (detail) => live && setState({ key, status: "ready", detail }),
      (e: unknown) => live && setState({ key, status: "error", error: e instanceof Error ? e.message : "Could not load this message" }),
    );
    return () => {
      live = false;
    };
  }, [store, key]);
  if (!key) return null;
  return state && state.key === key ? state : { key, status: "loading" };
}

const SEC_ICON: Record<SecurityState["kind"], Icon> = { transport: ShieldWarning, e2e: LockKey, unknown: Question };
const SEC_COLOR: Record<SecurityState["kind"], string> = {
  transport: "border-sec-transport/40 bg-sec-transport-bg text-sec-transport",
  e2e: "border-sec-e2e/40 bg-sec-e2e-bg text-sec-e2e",
  unknown: "border-line-strong bg-hover text-fg-2",
};

function SecurityBadge({ s }: { s: SecurityState }) {
  const [open, setOpen] = useState(false);
  const Ic = SEC_ICON[s.kind];
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium ${SEC_COLOR[s.kind]}`}
      >
        <Ic size={12} weight="bold" aria-hidden="true" />
        {s.label}
        {s.signed && <span className="font-normal opacity-80">, signed (not verified)</span>}
      </button>
      {open && (
        <p className="m-0 mt-1 max-w-[62ch] text-xs text-fg-2">
          {s.detail}
          {s.tlsNote && <> {s.tlsNote}</>}
        </p>
      )}
    </div>
  );
}

const VERDICT_TEXT: Record<AuthVerdict, string> = {
  pass: "pass",
  fail: "fail",
  softfail: "soft fail",
  neutral: "neutral",
  none: "none",
  temperror: "temporary error",
  permerror: "permanent error",
  unknown: "unknown",
};

function AuthChip({ name, v }: { name: string; v: AuthVerdict }) {
  const bad = v === "fail" || v === "softfail" || v === "permerror";
  const Ic = v === "pass" ? Check : bad ? XIcon : Question;
  return (
    <span
      className={`inline-flex h-6 items-center gap-1 rounded-full border px-2 font-mono text-[0.6875rem] ${bad ? "border-danger/50 text-danger" : "border-line text-fg-2"}`}
      title={`${name}: ${VERDICT_TEXT[v]}${v === "unknown" ? " (not reported by the receiving server)" : ""}`}
    >
      <Ic size={11} weight="bold" aria-hidden="true" />
      {name} {VERDICT_TEXT[v]}
    </span>
  );
}

const RISKY = /\.(exe|msi|bat|cmd|com|scr|pif|js|jse|vbs|vbe|wsf|ps1|jar|apk|dmg|app|lnk|hta|html?|xhtml|svg|svgz|xml|swf)$/i;

function AttachmentChip({ a, accountId }: { a: AttachmentInfo; accountId: string }) {
  const risky = RISKY.test(a.name) || /svg|html|javascript|x-msdownload/i.test(a.type);
  return (
    <a
      href={downloadUrl(accountId, a.blobId, a.name)}
      download={a.name}
      rel="noopener noreferrer"
      title={risky ? "This type of file can run code if opened. It is download-only here." : `Download ${a.name}`}
      className="flex h-9 max-w-[18rem] items-center gap-2 rounded-[10px] border border-line-strong bg-raised px-3 text-xs text-fg transition-colors duration-150 hover:border-accent/50"
    >
      <FileIcon size={14} aria-hidden="true" className="shrink-0 text-fg-3" />
      <span className="min-w-0 truncate">{a.name}</span>
      <span className="shrink-0 font-mono text-[0.6875rem] text-fg-3">{formatBytes(a.size)}</span>
      {risky && <Warning size={12} weight="bold" aria-label="Can contain code" className="shrink-0 text-sec-transport" />}
      <DownloadSimple size={13} aria-hidden="true" className="shrink-0 text-fg-3" />
    </a>
  );
}

function ToolbarButton(p: { label: string; icon: Icon; onClick: () => void; pressed?: boolean; shortcut?: string; text?: string }) {
  const Ic = p.icon;
  return (
    <button
      type="button"
      aria-label={p.label}
      aria-pressed={p.pressed}
      title={p.shortcut ? `${p.label} (${p.shortcut})` : p.label}
      onClick={p.onClick}
      className={`flex h-8 items-center gap-1.5 rounded-[10px] px-2 text-xs transition-colors duration-150 hover:bg-hover hover:text-fg ${p.pressed ? "text-fg" : "text-fg-2"}`}
    >
      <Ic size={16} weight={p.pressed ? "fill" : "regular"} aria-hidden="true" />
      {p.text && <span className="hidden lg:inline">{p.text}</span>}
    </button>
  );
}

function Recipients({ label, list }: { label: string; list: { name: string | null; email: string }[] }) {
  if (!list.length) return null;
  return (
    <div className="flex gap-2">
      <dt className="w-16 shrink-0 font-mono text-[0.6875rem] uppercase leading-5 tracking-[0.04em] text-fg-3">{label}</dt>
      <dd className="m-0 min-w-0 break-words text-fg-2">{list.map(formatAddress).join(", ")}</dd>
    </div>
  );
}

export function ReadingPane(p: ReadingPaneProps) {
  const { store, summary } = p;
  const ds = useDetail(store, summary && p.multiCount <= 1 ? summary.key : null);
  const detail = ds?.status === "ready" ? ds.detail! : null;

  const [showDetails, setShowDetails] = useState(false);
  const [remote, setRemote] = useState<string | null>(null); // key of the message the user allowed remote images for
  const [view, setView] = useState<"html" | "text">("html");
  const [thread, setThread] = useState<{ key: string; items: MailSummary[] } | null>(null);
  const [threadOpen, setThreadOpen] = useState(false);

  const key = summary?.key ?? null;
  useEffect(() => {
    setShowDetails(false);
    setView("html");
    setThreadOpen(false);
  }, [key]);

  // Conversation: one Thread/get when a message opens.
  useEffect(() => {
    if (!summary || p.multiCount > 1) return;
    let live = true;
    store.loadThread(summary.accountId, summary.threadId).then(
      (items) => live && setThread({ key: summary.key, items }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [store, summary?.key, summary?.threadId, p.multiCount]);

  const inline = useInlineImages(detail);
  const allowRemote = detail !== null && remote === detail.summary.key;
  const useHtml = detail?.html != null && view === "html" && !(detail.truncated && detail.text);
  const frame = useFrameContent(useHtml && detail ? detail.html! : "", allowRemote, inline);

  const security = useMemo(() => (detail ? deriveSecurityState(detail) : null), [detail]);
  const auth = useMemo(() => (detail ? parseAuthenticationResults(detail.authenticationResults) : null), [detail]);
  const hints = useMemo(() => (detail && auth ? phishingHints(detail, auth) : []), [detail, auth]);
  const mismatches = frame.result.links.filter((l) => l.mismatch);

  if (p.multiCount > 1) {
    return (
      <div ref={p.paneRef as React.RefObject<HTMLDivElement>} className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center">
        <p className="m-0 text-sm font-medium text-fg">{p.multiCount} messages selected</p>
        <p className="m-0 max-w-[30ch] text-xs text-fg-3">Use the toolbar above the list, or press e to archive and # to delete.</p>
      </div>
    );
  }
  if (!summary) {
    return (
      <div ref={p.paneRef as React.RefObject<HTMLDivElement>} className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center">
        <span aria-hidden="true" className="mb-2 grid size-12 place-items-center rounded-full border border-line-strong bg-raised text-accent"><EnvelopeSimple size={22} /></span>
        <p className="m-0 text-[1.0625rem] font-semibold tracking-tight text-fg">No message selected</p>
        <p className="m-0 max-w-[30ch] text-xs text-fg-3">Pick a message from the list. Press ? to see keyboard shortcuts.</p>
      </div>
    );
  }

  const unread = isUnread(summary);
  const starred = isStarred(summary);
  const from = summary.from;
  const others = thread && thread.key === summary.key ? thread.items.filter((t) => t.id !== summary.id) : [];

  return (
    <div ref={p.paneRef as React.RefObject<HTMLDivElement>} tabIndex={-1} className="flex h-full min-h-0 flex-col outline-none">
      <div className="flex h-12 shrink-0 items-center gap-0.5 border-b border-line px-3">
        {p.onBack && (
          <button
            type="button"
            aria-label="Back to message list"
            onClick={p.onBack}
            className="mr-1 grid size-8 place-items-center rounded-[10px] text-fg-2 hover:bg-hover"
          >
            <CaretLeft size={16} aria-hidden="true" />
          </button>
        )}
        {p.isDraftView ? (
          <Button variant="secondary" className="h-7" onClick={() => p.onEditDraft(summary)}>
            Edit draft
          </Button>
        ) : (
          <>
            <ToolbarButton label="Reply" icon={ArrowBendUpLeft} shortcut="r" text="Reply" onClick={() => detail && p.onReply("reply", detail)} />
            <ToolbarButton label="Reply all" icon={ArrowBendDoubleUpLeft} shortcut="a" onClick={() => detail && p.onReply("replyAll", detail)} />
            <ToolbarButton label="Forward" icon={ArrowBendUpRight} shortcut="f" onClick={() => detail && p.onReply("forward", detail)} />
          </>
        )}
        <span className="flex-1" />
        <ToolbarButton label={starred ? "Remove star" : "Star"} icon={Star} pressed={starred} shortcut="s" onClick={p.onToggleStar} />
        <ToolbarButton label={unread ? "Mark as read" : "Mark as unread"} icon={unread ? EnvelopeSimpleOpen : EnvelopeSimple} shortcut="u" onClick={p.onToggleRead} />
        <ToolbarButton label="Archive" icon={Archive} shortcut="e" onClick={p.onArchive} />
        <ToolbarButton label="Delete" icon={Trash} shortcut="#" onClick={p.onTrash} />
      </div>

      <div className="max-h-[55%] shrink-0 overflow-y-auto border-b border-line px-5 py-5 md:px-7">
        <h1 className="m-0 break-words text-[1.5rem] font-semibold leading-[1.15] tracking-[-0.025em]">{summary.subject || "(no subject)"}</h1>
        <div className="mt-4 flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="m-0 truncate text-[0.9375rem] text-fg">
              <span className="font-semibold">{addressLabel(from)}</span>
              {from?.name && <span className="ml-2 font-mono text-xs text-fg-3">{from.email}</span>}
            </p>
            <p className="m-0 mt-0.5 truncate text-[0.8125rem] text-fg-3">
              To {summary.to.length ? summary.to.map((a) => addressLabel(a)).join(", ") : "(undisclosed)"}
            </p>
          </div>
          <time dateTime={summary.receivedAt} title={formatFullDate(summary.receivedAt)} className="shrink-0 pt-1 font-mono text-[0.6875rem] tabular-nums text-fg-3">
            {formatListTime(summary.ts)}
          </time>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-1.5">
          {security && <SecurityBadge s={security} />}
          {auth && (
            <>
              <AuthChip name="SPF" v={auth.spf} />
              <AuthChip name="DKIM" v={auth.dkim} />
              <AuthChip name="DMARC" v={auth.dmarc} />
            </>
          )}
          <button
            type="button"
            aria-expanded={showDetails}
            onClick={() => setShowDetails((v) => !v)}
            className="inline-flex h-6 items-center gap-1 rounded-full px-2 font-mono text-[0.6875rem] text-fg-3 hover:text-fg"
          >
            <CaretRight size={10} weight="bold" aria-hidden="true" className={`transition-transform duration-100 ${showDetails ? "rotate-90" : ""}`} />
            Details
          </button>
        </div>

        {showDetails && detail && (
          <dl className="m-0 mt-3 flex flex-col gap-1.5 rounded-[12px] border border-line bg-app px-3.5 py-3 text-xs">
            <Recipients label="From" list={summary.from ? [summary.from] : []} />
            <Recipients label="To" list={summary.to} />
            <Recipients label="Cc" list={detail.cc} />
            <Recipients label="Bcc" list={detail.bcc} />
            <Recipients label="Reply-To" list={detail.replyTo} />
            <div className="flex gap-2">
              <dt className="w-16 shrink-0 font-mono text-[0.6875rem] uppercase leading-5 tracking-[0.04em] text-fg-3">Date</dt>
              <dd className="m-0 text-fg-2">{formatFullDate(detail.sentAt ?? summary.receivedAt)}</dd>
            </div>
            {auth?.authservId && (
              <div className="flex gap-2">
                <dt className="w-16 shrink-0 font-mono text-[0.6875rem] uppercase leading-5 tracking-[0.04em] text-fg-3">Checked</dt>
                <dd className="m-0 break-all text-fg-2">{auth.authservId} (topmost Authentication-Results header only)</dd>
              </div>
            )}
          </dl>
        )}

        {hints.length > 0 && (
          <div role="note" aria-label="Phishing indicators" className="mt-3 rounded-[12px] border border-sec-transport/40 bg-sec-transport-bg px-2.5 py-2 text-xs text-fg">
            <p className="m-0 flex items-center gap-1.5 font-medium text-sec-transport">
              <Warning size={14} weight="bold" aria-hidden="true" />
              Be careful with this message
            </p>
            <ul className="m-0 mt-1 list-disc pl-5 text-fg-2">
              {hints.map((h) => (
                <li key={h.id}>{h.text}</li>
              ))}
            </ul>
          </div>
        )}

        {detail && detail.attachments.filter((a) => !a.cid || a.disposition !== "inline").length > 0 && (
          <section aria-label="Attachments" className="mt-3">
            <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
              {detail.attachments
                .filter((a) => !a.cid || a.disposition !== "inline")
                .map((a) => (
                  <li key={a.blobId + a.name}>
                    <AttachmentChip a={a} accountId={summary.accountId} />
                  </li>
                ))}
            </ul>
          </section>
        )}

        {others.length > 0 && (
          <section aria-label="Conversation" className="mt-3">
            <button
              type="button"
              aria-expanded={threadOpen}
              onClick={() => setThreadOpen((v) => !v)}
              className="inline-flex items-center gap-1 text-xs text-fg-2 hover:text-fg"
            >
              <CaretRight size={10} weight="bold" aria-hidden="true" className={`transition-transform duration-100 ${threadOpen ? "rotate-90" : ""}`} />
              {others.length + 1} messages in this conversation
            </button>
            {threadOpen && (
              <ul className="m-0 mt-1 flex list-none flex-col p-0">
                {thread!.items.map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      aria-current={t.id === summary.id ? "true" : undefined}
                      onClick={() => t.id !== summary.id && p.onOpenThreadMessage(t)}
                      className={`flex h-7 w-full items-baseline gap-2 rounded-sm px-1.5 text-left text-xs hover:bg-hover ${t.id === summary.id ? "bg-active text-fg" : "text-fg-2"}`}
                    >
                      <span className="w-32 shrink-0 truncate font-medium">{addressLabel(t.from)}</span>
                      <span className="min-w-0 flex-1 truncate text-fg-3">{t.preview}</span>
                      <span className="shrink-0 tabular-nums text-fg-3">{formatListTime(t.ts)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {ds?.status === "loading" && (
          <div className="p-4">
            <Spinner label="Loading message" />
          </div>
        )}
        {ds?.status === "error" && (
          <div className="p-4">
            <Notice>{ds.error}</Notice>
          </div>
        )}
        {detail && (
          <Body
            detail={detail}
            security={security!}
            useHtml={useHtml}
            frameDoc={frame.doc}
            blocked={frame.result.blockedRemoteImages}
            trackers={frame.result.trackingPixels}
            allowRemote={allowRemote}
            mismatches={mismatches.length}
            onAllowRemote={(on) => setRemote(on ? detail.summary.key : null)}
            view={view}
            onView={setView}
          />
        )}
      </div>
    </div>
  );
}

function Body(p: {
  detail: MailDetail;
  security: SecurityState;
  useHtml: boolean;
  frameDoc: string;
  blocked: number;
  trackers: number;
  allowRemote: boolean;
  mismatches: number;
  onAllowRemote: (on: boolean) => void;
  view: "html" | "text";
  onView: (v: "html" | "text") => void;
}) {
  const { detail } = p;
  const both = detail.html !== null;
  // Plain text for HTML-only mail comes from the text of the HTML, never from its markup.
  const text = useMemo(() => (detail.text ? detail.text : detail.html ? htmlToText(detail.html) : ""), [detail.text, detail.html]);

  const banner: ReactNode[] = [];
  if (p.security.undecryptedPgp) {
    banner.push(
      <Notice key="pgp" tone="info">
        This message is OpenPGP encrypted and this client cannot decrypt it yet. The encrypted block is shown as received.
      </Notice>,
    );
  }
  if (detail.truncated) {
    banner.push(
      <Notice key="trunc" tone="info">
        This message is very large and was cut off for display.
      </Notice>,
    );
  }
  if (p.useHtml && p.blocked > 0 && !p.allowRemote) {
    banner.push(
      <div key="remote" role="region" aria-label="Remote content blocked" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-[12px] border border-line-strong bg-raised px-3.5 py-2.5 text-xs">
        <p className="m-0 min-w-0 flex-1 basis-64 text-fg-2">
          <span className="font-medium text-fg">
            {p.blocked} remote image{p.blocked === 1 ? "" : "s"} blocked
            {p.trackers > 0 && `, ${p.trackers} look${p.trackers === 1 ? "s" : ""} like a tracking pixel`}.
          </span>{" "}
          Loading them tells the sender you opened this message and shows them your IP address and device.
        </p>
        <Button className="h-7" onClick={() => p.onAllowRemote(true)}>
          Load remote images
        </Button>
      </div>,
    );
  }
  if (p.useHtml && p.allowRemote) {
    banner.push(
      <div key="loaded" className="flex items-center gap-3 rounded-[12px] border border-line px-3.5 py-2 text-xs text-fg-2">
        <span className="flex-1">Remote images are loaded for this message only.</span>
        <button type="button" onClick={() => p.onAllowRemote(false)} className="text-fg underline underline-offset-2 hover:text-fg-2">
          Block again
        </button>
      </div>,
    );
  }
  if (p.mismatches > 0) {
    banner.push(
      <Notice key="mm" tone="info">
        {p.mismatches === 1 ? "A link in this message shows" : `${p.mismatches} links in this message show`} an address that differs from where {p.mismatches === 1 ? "it goes" : "they go"}. Check the destination before you continue.
      </Notice>,
    );
  }

  return (
    <>
      {(banner.length > 0 || (both && text)) && (
        <div className="flex shrink-0 flex-col gap-2 px-5 pt-3 md:px-7">
          {banner.map((b, i) => (
            <Fragment key={i}>{b}</Fragment>
          ))}
          {both && text && !detail.truncated && (
            <div className="flex items-center gap-1 text-xs" role="group" aria-label="Message format">
              {(["html", "text"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={p.view === v}
                  onClick={() => p.onView(v)}
                  className={`h-6 rounded-full px-2.5 font-mono text-[0.6875rem] ${p.view === v ? "bg-active text-fg" : "text-fg-3 hover:text-fg"}`}
                >
                  {v === "html" ? "Formatted" : "Plain text"}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1">
        {p.useHtml ? (
          <div className="h-full min-h-[12rem] p-3 md:p-4">
            <MessageFrame doc={p.frameDoc} title="Message content" />
          </div>
        ) : (
          <div className="h-full overflow-y-auto px-5 py-5 md:px-7">
            <PlainText text={text} armor={p.security.undecryptedPgp} />
          </div>
        )}
      </div>
    </>
  );
}

function PlainText({ text, armor }: { text: string; armor: boolean }) {
  const lines = useMemo(() => text.slice(0, 200_000).split(/\r?\n/), [text]);
  const base = typeof window !== "undefined" ? window.location.origin : "";
  if (!text) return <p className="m-0 text-sm text-fg-3">This message has no text content.</p>;
  return (
    <div className={`max-w-[78ch] whitespace-pre-wrap break-words text-[0.9375rem] leading-[1.65] ${armor ? "font-mono text-xs text-fg-2" : "text-fg"}`}>
      {lines.map((line, i) => (
        <div key={i} className={/^\s*>/.test(line) ? "text-fg-3" : undefined}>
          {armor
            ? line || " "
            : linkifyText(line).map((seg, j) =>
                seg.href ? (
                  <a
                    key={j}
                    href={interstitialHref(base, seg.href)}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    title={`Opens a confirmation first: ${seg.href.slice(0, 120)}`}
                    className="text-fg underline decoration-fg-3 underline-offset-2 hover:decoration-fg"
                  >
                    {seg.text}
                  </a>
                ) : (
                  <Fragment key={j}>{seg.text}</Fragment>
                ),
              )}
          {!line && " "}
        </div>
      ))}
    </div>
  );
}
