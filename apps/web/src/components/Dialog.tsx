import { useEffect, useRef } from "react";
import type { ReactNode } from "react";

interface Props {
  open: boolean;
  label: string;
  onClose: () => void;
  children: ReactNode;
  /** "center" = modal box; "left" = slide-in drawer (mobile navigation). */
  variant?: "center" | "left";
  className?: string;
}

/** Thin wrapper over the native modal <dialog>: focus trap, inert background and Escape come from the platform. */
export function Dialog({ open, label, onClose, children, variant = "center", className = "" }: Props) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      // jsdom has no showModal; real browsers always do.
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    } else if (!open && d.open) {
      if (typeof d.close === "function") d.close();
      else d.removeAttribute("open");
    }
  }, [open]);

  const base =
    variant === "left"
      ? "m-0 h-dvh max-h-none w-[min(20rem,88vw)] max-w-none overflow-hidden border-r border-line-strong bg-sidebar p-0 text-fg backdrop:bg-black/60 backdrop:backdrop-blur-[2px]"
      : "m-auto max-h-[90dvh] w-[min(34rem,94vw)] overflow-hidden rounded-[16px] border border-line-strong bg-raised p-0 text-fg shadow-[0_40px_80px_-30px_#000c] backdrop:bg-black/60 backdrop:backdrop-blur-[2px]";

  return (
    <dialog
      ref={ref}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className={`${base} ${className}`}
    >
      {open && children}
    </dialog>
  );
}
