import { useEffect } from "react";
import { useMail } from "../state/mail";
import { moveActive } from "./nav";
import { focusSearch } from "../components/SearchBox";

function isTyping(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable || t.getAttribute("contenteditable") === "true") return true;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT";
}

/** Global single-key shortcuts. Ignored while typing, with a dialog open, or with modifiers (except Ctrl+K / Ctrl+A). */
export function useShortcuts(): void {
  const m = useMail();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (m.overlay === null) focusSearch();
        return;
      }
      if (isTyping(e.target) || m.overlay !== null || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (mod && e.key.toLowerCase() === "a" && !e.altKey) {
        e.preventDefault();
        m.selectAll();
        return;
      }
      if (mod || e.altKey) return;
      const detailId = m.activeId;
      switch (e.key) {
        case "j":
          moveActive(m, 1);
          break;
        case "k":
          moveActive(m, -1);
          break;
        case "Enter":
          break;
        case "/":
          e.preventDefault();
          focusSearch();
          break;
        case "c":
          if (m.accounts.length) m.openCompose();
          break;
        case "e":
          m.archive();
          break;
        case "#":
        case "Delete":
          m.remove();
          break;
        case "s":
          m.toggleStar();
          break;
        case "u":
          m.setUnread(true);
          break;
        case "x":
          if (detailId) m.toggleSelect(detailId);
          break;
        case "?":
          m.setOverlay("shortcuts");
          break;
        case "Escape":
          if (m.selected.size) m.clearSelection();
          break;
        case "r":
        case "a":
        case "f":
          // Reply/forward need the loaded message body; the reading pane owns that via a DOM event.
          if (detailId) window.dispatchEvent(new CustomEvent("unlisted:reply", { detail: e.key === "r" ? "reply" : e.key === "a" ? "replyAll" : "forward" }));
          break;
        default:
          return;
      }
      if (e.key !== "Enter") e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [m]);
}
