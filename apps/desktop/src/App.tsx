import { useEffect, useState } from "react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { WarningCircle } from "@phosphor-icons/react";
import { MailProvider, useMail } from "./state/mail";
import { applyTheme, getPrefs } from "./lib/prefs";
import { useShortcuts } from "./lib/useShortcuts";
import { useMedia } from "./lib/useMedia";
import { TitleBar } from "./components/TitleBar";
import { Sidebar } from "./components/Sidebar";
import { MessageList } from "./components/MessageList";
import { ReadingPane } from "./components/ReadingPane";
import { Compose } from "./components/Compose";
import { Onboarding } from "./components/Onboarding";
import { Settings } from "./components/Settings";
import { Shortcuts } from "./components/Shortcuts";
import { LinkInterstitial } from "./components/LinkInterstitial";
import { EditAccount } from "./components/EditAccount";
import { Toasts } from "./components/Toasts";
import { Button, EmptyState, Spinner } from "./components/ui";

function Panes() {
  const m = useMail();
  const wide = useMedia("(min-width: 1100px)");
  const narrow = useMedia("(max-width: 759px)");
  const [drawer, setDrawer] = useState(false);

  useEffect(() => {
    if (wide) setDrawer(false);
  }, [wide]);

  useShortcuts();

  const showList = !narrow || !m.activeId;
  const showPane = !narrow || !!m.activeId;

  return (
    <div className="relative h-full min-h-0">
      <div
        className="grid h-full min-h-0"
        style={{ gridTemplateColumns: narrow ? "minmax(0,1fr)" : wide ? "232px minmax(300px,380px) minmax(0,1fr)" : "minmax(300px,380px) minmax(0,1fr)" }}
      >
        {wide ? (
          <div className="min-h-0 border-r border-line">
            <Sidebar />
          </div>
        ) : null}
        {showList ? (
          <div className="min-h-0 border-r border-line">
            <MessageList />
          </div>
        ) : null}
        {showPane ? (
          <main className="min-h-0 min-w-0 bg-app" aria-label="Reading pane">
            <ReadingPane onBack={narrow ? () => m.open(null) : undefined} />
          </main>
        ) : null}
      </div>

      <AnimatePresence>
        {!wide && drawer ? (
          <div className="absolute inset-0 z-20" onKeyDown={(e) => e.key === "Escape" && setDrawer(false)}>
            <motion.div className="absolute inset-0 bg-black/50" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} onClick={() => setDrawer(false)} aria-hidden="true" />
            <motion.div className="absolute inset-y-0 left-0 w-[260px] border-r border-line-strong shadow-2xl" initial={{ x: -270 }} animate={{ x: 0 }} exit={{ x: -270 }} transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}>
              <Sidebar onNavigate={() => setDrawer(false)} />
            </motion.div>
          </div>
        ) : null}
      </AnimatePresence>
      <DrawerToggle show={!wide} open={() => setDrawer(true)} />
    </div>
  );
}

/** Lets the title bar's menu button reach the drawer state without lifting it above the panes. */
function DrawerToggle({ show, open }: { show: boolean; open: () => void }) {
  useEffect(() => {
    if (!show) return;
    const on = () => open();
    window.addEventListener("unlisted:menu", on);
    return () => window.removeEventListener("unlisted:menu", on);
  }, [show, open]);
  return null;
}

function Content() {
  const m = useMail();
  if (m.bootError)
    return <EmptyState icon={WarningCircle} title="The mail engine did not respond" body={m.bootError} action={<Button onClick={() => window.location.reload()}>Reload</Button>} />;
  if (!m.ready)
    return (
      <div className="grid h-full place-items-center" aria-busy="true">
        <span className="flex items-center gap-2 text-sm text-fg-3">
          <Spinner /> Starting
        </span>
      </div>
    );
  return (
    <>
      {/* The add-account screen covers the app; keep what is underneath out of the tab order and the a11y tree. */}
      <div className="h-full" inert={m.overlay === "onboarding"}>
        <Panes />
      </div>
      <AnimatePresence>{m.compose ? <Compose key={m.compose.key} init={m.compose.init} /> : null}</AnimatePresence>
      {m.overlay === "onboarding" ? <Onboarding closable={m.accounts.length > 0} /> : null}
      <AnimatePresence>{m.overlay === "settings" ? <Settings key="settings" /> : null}</AnimatePresence>
      <AnimatePresence>{m.overlay === "shortcuts" ? <Shortcuts key="shortcuts" /> : null}</AnimatePresence>
      <AnimatePresence>{m.editingAccount ? <EditAccount key={m.editingAccount} accountId={m.editingAccount} /> : null}</AnimatePresence>
      <AnimatePresence>{m.link ? <LinkInterstitial key="link" url={m.link} /> : null}</AnimatePresence>
      <Toasts />
    </>
  );
}

function Shell() {
  const wide = useMedia("(min-width: 1100px)");
  const [maximized, setMaximized] = useState(false);
  return (
    <div className="app-shell" data-maximized={maximized}>
      <TitleBar onMaximizedChange={setMaximized} onMenu={wide ? undefined : () => window.dispatchEvent(new Event("unlisted:menu"))} />
      <div className="app-inner">
        <Content />
      </div>
    </div>
  );
}

export function App() {
  useEffect(() => applyTheme(getPrefs().theme), []);
  return (
    <MotionConfig reducedMotion="user">
      <MailProvider>
        <Shell />
      </MailProvider>
    </MotionConfig>
  );
}
