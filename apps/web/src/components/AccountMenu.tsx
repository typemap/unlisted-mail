import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { DURATION, EASE_OUT } from "@pm/ui";
import { CaretUpDown, GearSix, SignOut } from "@phosphor-icons/react";
import { postLogout } from "../api/auth";
import type { SessionInfo } from "../api/auth";
import { useSignedOut } from "../auth/useSignedOut";

interface Props {
  session: SessionInfo;
  onOpenSettings: () => void;
  placement: "up" | "down";
  /** Compact = avatar only (mobile header). */
  compact?: boolean;
}

export function AccountMenu({ session, onOpenSettings, placement, compact = false }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const signedOut = useSignedOut();
  const logout = useMutation({ mutationFn: postLogout, onSuccess: signedOut });
  const login = session.user.login;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  useEffect(() => {
    if (open) rootRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open]);

  function close(restoreFocus = true) {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }

  function onMenuKey(e: KeyboardEvent<HTMLDivElement>) {
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(i + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(i - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  }

  const itemCls =
    "flex h-9 w-full items-center gap-2 rounded-[8px] px-2.5 text-left text-sm text-fg hover:bg-hover focus-visible:bg-hover disabled:text-fg-off";

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={compact ? `Account: ${login}` : undefined}
        onClick={() => setOpen((v) => !v)}
        className={`flex h-10 items-center gap-2.5 rounded-[10px] bg-transparent text-sm text-fg transition-colors duration-150 hover:bg-hover ${
          compact ? "px-1" : "w-full px-1.5"
        }`}
      >
        <span
          aria-hidden="true"
          className="grid size-6 shrink-0 place-items-center rounded-full border border-line-strong bg-raised font-mono text-2xs font-medium uppercase text-accent"
        >
          {login.slice(0, 1)}
        </span>
        {!compact && (
          <>
            <span className="min-w-0 flex-1 truncate text-left">{login}</span>
            <CaretUpDown size={12} aria-hidden="true" className="shrink-0 text-fg-3" />
          </>
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            id={menuId}
            role="menu"
            aria-label="Account"
            onKeyDown={onMenuKey}
            initial={{ opacity: 0, y: placement === "up" ? 4 : -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: DURATION.fast, ease: EASE_OUT }}
            className={`absolute z-30 w-60 rounded-[14px] border border-line-strong bg-raised p-1.5 shadow-[0_24px_60px_-20px_#000d] ${
              placement === "up" ? "bottom-full left-0 mb-1" : "right-0 top-full mt-1"
            }`}
          >
            <p className="m-0 truncate px-2 py-1.5 text-xs text-fg-3">
              Signed in as <span className="text-fg-2">{login}</span>
            </p>
            <div role="separator" className="my-1 h-px bg-line" />
            <button
              type="button"
              role="menuitem"
              className={itemCls}
              onClick={() => {
                close(false);
                onOpenSettings();
              }}
            >
              <GearSix size={16} aria-hidden="true" />
              Settings
            </button>
            <button
              type="button"
              role="menuitem"
              className={itemCls}
              disabled={logout.isPending}
              onClick={() => logout.mutate()}
            >
              <SignOut size={16} aria-hidden="true" />
              {logout.isPending ? "Logging out…" : "Log out"}
            </button>
            {logout.isError && (
              <p role="alert" className="m-0 px-2 py-1.5 text-xs text-danger">
                Couldn&apos;t log out: the server is unreachable. You are still signed in.
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
