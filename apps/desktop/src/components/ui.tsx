import { forwardRef, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Spinner as SpinnerIcon, X } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";

type Variant = "primary" | "ghost" | "outline" | "danger";

const VARIANT: Record<Variant, string> = {
  primary: "bg-accent text-accent-fg hover:bg-accent-hover disabled:bg-active disabled:text-fg-off",
  ghost: "text-fg-2 hover:bg-hover hover:text-fg disabled:text-fg-off disabled:hover:bg-transparent",
  outline: "border border-line-strong text-fg hover:bg-hover disabled:text-fg-off disabled:hover:bg-transparent",
  danger: "border border-danger/40 text-danger hover:bg-danger/10 disabled:opacity-50",
};

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; icon?: Icon; busy?: boolean; size?: "sm" | "md" }
>(function Button({ variant = "outline", icon: Ic, busy, size = "md", className = "", children, disabled, type = "button", ...rest }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || busy}
      className={`inline-flex ${size === "sm" ? "h-8 px-3 text-xs" : "h-9 px-3.5 text-sm"} shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-[10px] font-medium transition-colors duration-150 ${VARIANT[variant]} ${className}`}
      {...rest}
    >
      {busy ? <SpinnerIcon size={15} className="spin" aria-hidden="true" /> : Ic ? <Ic size={15} aria-hidden="true" /> : null}
      {children}
    </button>
  );
});

export const IconButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { icon: Icon; label: string; active?: boolean; shortcut?: string; weight?: "regular" | "fill" }
>(function IconButton({ icon: Ic, label, active, shortcut, weight = "regular", className = "", type = "button", ...rest }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : label}
      aria-pressed={active === undefined ? undefined : active}
      className={`grid h-8 w-8 shrink-0 place-items-center rounded-[8px] transition-colors duration-150 disabled:text-fg-off ${active ? "text-accent" : "text-fg-2 hover:bg-hover hover:text-fg"} ${className}`}
      {...rest}
    >
      <Ic size={17} weight={weight} aria-hidden="true" />
    </button>
  );
});

export function Spinner({ size = 16, className = "" }: { size?: number; className?: string }) {
  return <SpinnerIcon size={size} className={`spin ${className}`} aria-hidden="true" />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-[5px] border border-line-strong bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg-2">{children}</kbd>;
}

export function Switch({ checked, onChange, label, describedBy }: { checked: boolean; onChange: (v: boolean) => void; label: string; describedBy?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      {...(describedBy ? { "aria-describedby": describedBy } : {})}
      onClick={() => onChange(!checked)}
      className={`relative h-6 w-10 shrink-0 rounded-full border transition-colors duration-150 ${checked ? "border-accent bg-accent" : "border-line-strong bg-raised"}`}
    >
      <span
        className={`absolute top-[3px] h-4 w-4 rounded-full transition-all duration-150 ${checked ? "left-[19px] bg-accent-fg" : "left-[3px] bg-fg-3"}`}
      />
    </button>
  );
}

/** Modal with a focus trap, Escape to close and focus restore. */
export function Modal({ title, onClose, children, width = 480, labelledBy }: { title: string; onClose: () => void; children: ReactNode; width?: number; labelledBy?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>("[data-autofocus], button, input, select, textarea, [href]");
    first?.focus();
    return () => prev?.focus?.();
  }, []);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab" || !ref.current) return;
    const f = [...ref.current.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select, textarea, [href], [tabindex]:not([tabindex='-1'])")];
    if (f.length === 0) return;
    const a = document.activeElement;
    if (e.shiftKey && a === f[0]) {
      e.preventDefault();
      f[f.length - 1]?.focus();
    } else if (!e.shiftKey && a === f[f.length - 1]) {
      e.preventDefault();
      f[0]?.focus();
    }
  };
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center p-6" onKeyDown={onKey}>
      <motion.div className="absolute inset-0 bg-black/55" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} onClick={onClose} aria-hidden="true" />
      <motion.div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={labelledBy ? undefined : title}
        {...(labelledBy ? { "aria-labelledby": labelledBy } : {})}
        style={{ width }}
        className="relative max-h-full max-w-full overflow-auto rounded-[14px] border border-line-strong bg-raised shadow-[0_30px_60px_-20px_#000c]"
        initial={{ opacity: 0, y: 8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 4 }}
        transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
      >
        {children}
      </motion.div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  return (
    <Modal title={title} onClose={onCancel} width={420}>
      <div className="p-5">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        <div className="mt-2 text-sm leading-relaxed text-fg-2">{body}</div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={onCancel} data-autofocus>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} busy={busy ?? false}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function CloseButton({ onClick, label = "Close" }: { onClick: () => void; label?: string }) {
  return <IconButton icon={X} label={label} onClick={onClick} />;
}

export function EmptyState({ icon: Ic, title, body, action }: { icon: Icon; title: string; body?: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid h-full place-items-center p-8 text-center">
      <div className="flex max-w-xs flex-col items-center">
        <span className="grid h-12 w-12 place-items-center rounded-full border border-line-strong bg-raised text-fg-2">
          <Ic size={20} aria-hidden="true" />
        </span>
        <h2 className="mt-4 text-[15px] font-semibold tracking-tight">{title}</h2>
        {body ? <p className="mt-1.5 text-sm leading-relaxed text-fg-2">{body}</p> : null}
        {action ? <div className="mt-4">{action}</div> : null}
      </div>
    </div>
  );
}

export function Fade({ show, children }: { show: boolean; children: ReactNode }) {
  return <AnimatePresence initial={false}>{show ? children : null}</AnimatePresence>;
}
