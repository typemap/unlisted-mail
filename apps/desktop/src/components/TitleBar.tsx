import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { inTauri } from "../ipc/client";
import { Brand } from "./Brand";

function Glyph({ kind }: { kind: "min" | "max" | "restore" | "close" }) {
  const common = { width: 10, height: 10, viewBox: "0 0 10 10", fill: "none", stroke: "currentColor", strokeWidth: 1.2, "aria-hidden": true } as const;
  switch (kind) {
    case "min":
      return (
        <svg {...common}>
          <path d="M1 5.5h8" />
        </svg>
      );
    case "max":
      return (
        <svg {...common}>
          <rect x="1.2" y="1.2" width="7.6" height="7.6" rx="1.4" />
        </svg>
      );
    case "restore":
      return (
        <svg {...common}>
          <rect x="1.2" y="2.8" width="6" height="6" rx="1.3" />
          <path d="M3 2.6V2.3a1.1 1.1 0 0 1 1.1-1.1h3.6a1.1 1.1 0 0 1 1.1 1.1V6a1.1 1.1 0 0 1-1.1 1.1h-.4" />
        </svg>
      );
    case "close":
      return (
        <svg {...common}>
          <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" />
        </svg>
      );
  }
}

/**
 * The window is frameless. The empty strip is a drag region (`data-tauri-drag-region`: Tauri also toggles maximize on
 * double-click there). The controls call the window API; in a plain browser (mock mode) they are inert.
 */
export function TitleBar({ onMaximizedChange, onMenu }: { onMaximizedChange: (m: boolean) => void; onMenu?: (() => void) | undefined }) {
  const [maximized, setMaximized] = useState(false);
  const tauri = inTauri();

  useEffect(() => {
    if (!tauri) return;
    const w = getCurrentWindow();
    let off: (() => void) | undefined;
    let dead = false;
    const sync = () => void w.isMaximized().then((m) => {
      if (dead) return;
      setMaximized(m);
      onMaximizedChange(m);
    });
    sync();
    void w.onResized(sync).then((u) => (dead ? u() : (off = u)));
    return () => {
      dead = true;
      off?.();
    };
  }, [tauri, onMaximizedChange]);

  const run = (fn: (w: ReturnType<typeof getCurrentWindow>) => Promise<void>) => () => {
    if (tauri) void fn(getCurrentWindow());
  };

  return (
    <header data-tauri-drag-region className="flex h-11 shrink-0 select-none items-center justify-between pl-4 pr-2" role="banner">
      <div data-tauri-drag-region className="flex items-center gap-3">
        {onMenu ? (
          <button type="button" className="win-btn !w-8" aria-label="Open mailboxes" onClick={onMenu}>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
              <path d="M1.5 3.5h11M1.5 7h11M1.5 10.5h11" />
            </svg>
          </button>
        ) : null}
        <span data-tauri-drag-region className="pointer-events-none">
          <Brand />
        </span>
        <span data-tauri-drag-region className="pill pointer-events-none">
          Mail
        </span>
      </div>
      <div className="flex items-center gap-0.5" role="group" aria-label="Window controls">
        <button type="button" className="win-btn" aria-label="Minimize" title="Minimize" onClick={run((w) => w.minimize())}>
          <Glyph kind="min" />
        </button>
        <button type="button" className="win-btn" aria-label={maximized ? "Restore" : "Maximize"} title={maximized ? "Restore" : "Maximize"} onClick={run((w) => w.toggleMaximize())}>
          <Glyph kind={maximized ? "restore" : "max"} />
        </button>
        <button type="button" className="win-btn close" aria-label="Close" title="Close" onClick={run((w) => w.close())}>
          <Glyph kind="close" />
        </button>
      </div>
    </header>
  );
}
