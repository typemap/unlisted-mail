import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import { DURATION, EASE_OUT } from "@pm/ui";
import { Check } from "@phosphor-icons/react";

export interface MenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  /** Draws a radio/check mark (selected scope, current folder). */
  checked?: boolean;
  separatorBefore?: boolean;
  /** Secondary text on the right (counts, account). */
  hint?: string;
  onSelect: () => void;
}

export type MenuAnchor = { x: number; y: number } | { rect: DOMRect };

interface Props {
  label: string;
  items: MenuItem[];
  anchor: MenuAnchor;
  onClose: () => void;
  /** Where focus goes when the menu closes through Escape or selection. */
  returnFocusTo?: HTMLElement | null;
  minWidth?: number;
}

/** Popover menu (context menu and dropdown). Portalled so pane overflow never clips it. */
export function Menu({ label, items, anchor, onClose, returnFocusTo, minWidth = 200 }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left: number;
    let top: number;
    if ("rect" in anchor) {
      left = anchor.rect.left;
      top = anchor.rect.bottom + 4;
      if (top + height > vh - 8) top = Math.max(8, anchor.rect.top - height - 4);
    } else {
      left = anchor.x;
      top = anchor.y;
    }
    left = Math.max(8, Math.min(left, vw - width - 8));
    top = Math.max(8, Math.min(top, vh - height - 8));
    setPos({ left, top });
  }, [anchor]);

  const placed = pos !== null;
  useEffect(() => {
    if (placed) ref.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus();
  }, [placed]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const dismiss = () => onClose();
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [onClose]);

  function close(restore: boolean) {
    onClose();
    if (restore) returnFocusTo?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const els = [...e.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')];
    const i = els.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      els[(n + els.length) % els.length]?.focus();
    };
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? -1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(els.length - 1);
    else if (e.key === "Tab") {
      e.preventDefault();
      close(true);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const next = els.find((el, idx) => idx > i && el.textContent?.trim().toLowerCase().startsWith(e.key.toLowerCase())) ??
        els.find((el) => el.textContent?.trim().toLowerCase().startsWith(e.key.toLowerCase()));
      if (next) {
        e.preventDefault();
        next.focus();
      }
    }
  }

  return createPortal(
    <motion.div
      ref={ref}
      role="menu"
      aria-label={label}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      initial={{ opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: DURATION.fast, ease: EASE_OUT }}
      style={{ position: "fixed", left: pos?.left ?? 0, top: pos?.top ?? 0, minWidth, visibility: pos ? "visible" : "hidden" }}
      className="z-50 max-h-[min(24rem,calc(100dvh-16px))] overflow-y-auto rounded-[14px] border border-line-strong bg-raised p-1.5 shadow-[0_24px_60px_-20px_#000d]"
    >
      {items.map((it) => (
        <div key={it.id}>
          {it.separatorBefore && <div role="separator" className="my-1 h-px bg-line" />}
          <button
            type="button"
            role={it.checked !== undefined ? "menuitemradio" : "menuitem"}
            aria-checked={it.checked}
            aria-disabled={it.disabled || undefined}
            tabIndex={-1}
            onClick={() => {
              if (it.disabled) return;
              close(true);
              it.onSelect();
            }}
            className={`flex h-8 w-full items-center gap-2 rounded-[8px] px-2.5 text-left text-sm hover:bg-hover focus-visible:bg-hover focus-visible:outline-none ${
              it.disabled ? "cursor-default text-fg-off" : it.danger ? "text-danger" : "text-fg"
            }`}
          >
            <span className="grid size-4 shrink-0 place-items-center text-fg-2" aria-hidden="true">
              {it.checked ? <Check size={14} weight="bold" /> : it.icon}
            </span>
            <span className="min-w-0 flex-1 truncate">{it.label}</span>
            {it.hint && <span className="shrink-0 text-xs text-fg-3">{it.hint}</span>}
            {it.shortcut && <kbd className="shrink-0 font-mono text-[0.6875rem] text-fg-3">{it.shortcut}</kbd>}
          </button>
        </div>
      ))}
    </motion.div>,
    document.body,
  );
}
