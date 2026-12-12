import { useState } from "react";
import { MotionConfig } from "motion/react";
import { HealthStatus } from "./HealthStatus";
import { SettingsDialog } from "../settings/SettingsDialog";
import type { SessionInfo } from "../api/auth";
import { MailApp } from "../mail/ui/MailApp";

export { SIDEBAR, LIST } from "../mail/ui/MailApp";

/** Frame of the signed-in app: the mail client, the status bar and the settings dialog. */
export function AppShell({ session }: { session: SessionInfo }) {
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <MotionConfig reducedMotion="user">
      <div className="frame-shell">
        <div className="frame-shell-inner flex flex-col">
          <div className="ambient-static" aria-hidden="true" />
          <div className="min-h-0 flex-1">
            <MailApp session={session} onOpenSettings={() => setSettingsOpen(true)} />
          </div>
          <footer
            className="flex shrink-0 items-center justify-center border-t border-line bg-app/80 px-4"
            style={{ height: "var(--size-statusbar)" }}
          >
            <HealthStatus />
          </footer>
        </div>
      </div>
      <SettingsDialog open={settingsOpen} session={session} onClose={() => setSettingsOpen(false)} />
    </MotionConfig>
  );
}
