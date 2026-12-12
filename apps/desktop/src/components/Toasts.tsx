import { AnimatePresence, motion } from "motion/react";
import { CheckCircle, WarningCircle, X } from "@phosphor-icons/react";
import { useMail } from "../state/mail";

export function Toasts() {
  const m = useMail();
  return (
    <div className="pointer-events-none absolute bottom-4 left-1/2 z-[60] flex -translate-x-1/2 flex-col items-center gap-2" role="region" aria-label="Notifications">
      <AnimatePresence initial={false}>
        {m.toasts.map((t) => (
          <motion.div
            key={t.id}
            layout
            role={t.tone === "error" ? "alert" : "status"}
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, transition: { duration: 0.12 } }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="pointer-events-auto flex max-w-[min(560px,90vw)] items-center gap-3 rounded-full border border-line-strong bg-raised py-1.5 pl-4 pr-1.5 text-[13px] text-fg shadow-[0_18px_40px_-14px_#000c]"
          >
            {t.tone === "error" ? <WarningCircle size={16} aria-hidden="true" className="shrink-0 text-danger" /> : <CheckCircle size={16} aria-hidden="true" className="shrink-0 text-accent" />}
            <span className="min-w-0 py-1">{t.text}</span>
            {t.undo ? (
              <button
                type="button"
                onClick={() => {
                  t.undo?.();
                  m.dismissToast(t.id);
                }}
                className="h-7 shrink-0 rounded-full px-3 text-[13px] font-semibold text-accent hover:bg-hover"
              >
                Undo
              </button>
            ) : null}
            <button type="button" aria-label="Dismiss" onClick={() => m.dismissToast(t.id)} className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-fg-3 hover:bg-hover hover:text-fg">
              <X size={12} aria-hidden="true" />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
