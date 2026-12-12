import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, Notice } from "../components/ui";
import { ApiError } from "../api/client";
import { formatClock } from "../auth/useCountdown";

export function SectionHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mb-3">
      <h3 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.015em] text-fg">{title}</h3>
      {children && <p className="m-0 mt-1 max-w-[60ch] text-xs text-fg-3">{children}</p>}
    </div>
  );
}

/** Destructive action with an in-place confirmation (no modal-on-modal, keyboard friendly). */
export function ConfirmButton({
  label,
  prompt,
  confirmLabel,
  onConfirm,
  busy = false,
  disabled = false,
  variant = "danger",
  ariaLabel,
}: {
  label: string;
  prompt: string;
  confirmLabel: string;
  onConfirm: () => void;
  busy?: boolean;
  disabled?: boolean;
  variant?: "danger" | "secondary";
  ariaLabel?: string;
}) {
  const [asking, setAsking] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);

  useEffect(() => {
    if (asking) confirmRef.current?.focus();
    else if (wasAsking.current) triggerRef.current?.focus();
    wasAsking.current = asking;
  }, [asking]);

  if (!asking) {
    return (
      <Button
        ref={triggerRef}
        variant={variant}
        disabled={disabled}
        aria-label={ariaLabel}
        onClick={() => setAsking(true)}
      >
        {label}
      </Button>
    );
  }
  return (
    <div
      role="group"
      aria-label={ariaLabel ?? label}
      className="flex flex-wrap items-center gap-2"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          setAsking(false);
        }
      }}
    >
      <span className="text-xs text-fg-2">{prompt}</span>
      <Button
        ref={confirmRef}
        variant={variant}
        busy={busy}
        onClick={() => {
          onConfirm();
          setAsking(false);
        }}
      >
        {confirmLabel}
      </Button>
      <Button variant="ghost" onClick={() => setAsking(false)}>
        Cancel
      </Button>
    </div>
  );
}

/** Message for a failed settings call. 429 includes the wait time. */
export function ErrorNotice({ error, remaining }: { error: unknown; remaining?: number }) {
  if (!error) return null;
  if (error instanceof ApiError) {
    if (error.status === 429) {
      return (
        <Notice>
          Too many attempts.{" "}
          {remaining && remaining > 0
            ? `Try again in ${formatClock(remaining)}.`
            : "Try again in a moment."}
        </Notice>
      );
    }
    if (error.isNetwork) return <Notice>Can&apos;t reach the server. Check your connection and retry.</Notice>;
    if (error.status >= 500) return <Notice>The server had a problem. Try again in a moment.</Notice>;
  }
  return <Notice>Something went wrong. Try again.</Notice>;
}

export function relativeTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "unknown";
  const diff = Math.round((t - now) / 1000);
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (abs < 45) return "just now";
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
  return rtf.format(Math.round(diff / 86400), "day");
}

export function absoluteTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}
