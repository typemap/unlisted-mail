import { useCallback, useEffect, useRef, useState } from "react";
import { CaretLeft, CaretRight, X } from "@phosphor-icons/react";
import type { SessionInfo } from "../api/auth";
import { Notice } from "../components/ui";
import { SecurityPanel } from "./SecurityPanel";
import { SessionsPanel } from "./SessionsPanel";

/** All planned settings sections. Only sections with real functionality are `available`. */
export const SECTIONS = [
  { id: "general", label: "General", available: false },
  { id: "appearance", label: "Appearance", available: false },
  { id: "mailboxes", label: "Mailboxes", available: false },
  { id: "domains", label: "Domains", available: false },
  { id: "aliases", label: "Aliases", available: false },
  { id: "identities", label: "Identities", available: false },
  { id: "signatures", label: "Signatures", available: false },
  { id: "privacy", label: "Privacy", available: false },
  { id: "keys", label: "Encryption keys", available: false },
  { id: "security", label: "Security", available: true },
  { id: "sessions", label: "Devices and sessions", available: true },
  { id: "filters", label: "Filters", available: false },
  { id: "storage", label: "Storage", available: false },
  { id: "backup", label: "Backup and recovery", available: false },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

interface Props {
  open: boolean;
  session: SessionInfo;
  onClose: () => void;
}

export function SettingsDialog({ open, session, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [section, setSection] = useState<SectionId>("security");
  const [detail, setDetail] = useState(false); // narrow screens: list vs detail
  const [codesPending, setCodesPending] = useState(false);
  const [closeBlocked, setCloseBlocked] = useState(false);
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      opener.current = document.activeElement;
      // jsdom has no showModal; real browsers always do.
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
      setDetail(false);
      setCloseBlocked(false);
    } else if (!open && d.open) {
      if (typeof d.close === "function") d.close();
      else d.removeAttribute("open");
      if (opener.current instanceof HTMLElement) opener.current.focus();
    }
  }, [open]);

  const requestClose = useCallback(() => {
    if (codesPending) {
      setCloseBlocked(true); // never throw away recovery codes the user has not saved
      return;
    }
    onClose();
  }, [codesPending, onClose]);

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];

  return (
    <dialog
      ref={ref}
      aria-labelledby="settings-title"
      onCancel={(e) => {
        e.preventDefault(); // we close through state so the guard applies
        requestClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) requestClose(); // backdrop click
      }}
      className="m-auto h-dvh max-h-none w-dvw max-w-none overflow-hidden border border-line-strong bg-raised p-0 text-fg shadow-[0_40px_100px_-20px_#000] backdrop:bg-black/60 backdrop:backdrop-blur-[2px] md:h-[min(40rem,90dvh)] md:w-[min(56rem,94vw)] md:rounded-[18px]"
    >
      {open && (
        <div className="flex h-full flex-col">
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-line px-5">
            <h2 id="settings-title" className="m-0 text-[1.0625rem] font-semibold tracking-[-0.015em]">
              Settings
            </h2>
            <button
              type="button"
              aria-label="Close settings"
              onClick={requestClose}
              className="grid size-8 place-items-center rounded-[10px] bg-transparent text-fg-2 hover:bg-hover hover:text-fg"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1">
            <nav
              aria-label="Settings sections"
              className={`min-h-0 w-full shrink-0 overflow-y-auto bg-sidebar p-3 md:block md:w-64 md:border-r md:border-line ${
                detail ? "hidden" : "block"
              }`}
            >
              <ul className="m-0 list-none p-0">
                {SECTIONS.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      aria-current={s.id === section ? "page" : undefined}
                      onClick={() => {
                        setSection(s.id);
                        setDetail(true);
                        setCloseBlocked(false);
                      }}
                      className={`flex h-9 w-full items-center justify-between gap-2 rounded-[10px] px-3 text-left text-sm transition-colors duration-150 hover:bg-hover ${
                        s.id === section ? "bg-active text-fg" : s.available ? "text-fg-2" : "text-fg-3"
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate">{s.label}</span>
                      {!s.available && <span className="shrink-0 font-mono text-[0.625rem] text-fg-3">Not available yet</span>}
                      <CaretRight size={12} aria-hidden="true" className="shrink-0 text-fg-3 md:hidden" />
                    </button>
                  </li>
                ))}
              </ul>
            </nav>

            <section
              aria-labelledby="settings-section-title"
              className={`min-h-0 min-w-0 flex-1 flex-col md:flex ${detail ? "flex" : "hidden"}`}
            >
              <div className="flex h-14 shrink-0 items-center gap-1 border-b border-line px-5 md:px-8">
                <button
                  type="button"
                  onClick={() => setDetail(false)}
                  aria-label="Back to settings sections"
                  className="-ml-2 grid size-8 place-items-center rounded-[10px] bg-transparent text-fg-2 hover:bg-hover md:hidden"
                >
                  <CaretLeft size={16} aria-hidden="true" />
                </button>
                <h2 id="settings-section-title" className="m-0 text-[1.0625rem] font-semibold tracking-[-0.015em]">
                  {current.label}
                </h2>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 md:px-8">
                {closeBlocked && (
                  <Notice className="mb-4">
                    Your new recovery codes are still on screen. Save them and tick &quot;I have saved these
                    codes&quot; before closing.
                  </Notice>
                )}
                {section === "security" && (
                  <SecurityPanel session={session} onCodesPending={setCodesPending} />
                )}
                {section === "sessions" && <SessionsPanel />}
                {!current.available && (
                  <div className="max-w-[44ch]">
                    <p className="m-0 text-sm font-medium text-fg">Not available yet</p>
                    <p className="m-0 mt-1 text-xs text-fg-3">
                      {current.label} settings have not been built. Nothing on this page can be changed.
                    </p>
                  </div>
                )}
              </div>
            </section>
          </div>
        </div>
      )}
    </dialog>
  );
}
