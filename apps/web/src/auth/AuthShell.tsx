import type { ReactNode } from "react";
import { MotionConfig, motion } from "motion/react";
import { Check } from "@phosphor-icons/react";
import { DURATION, EASE_OUT } from "@pm/ui";
import { Brand } from "../components/Brand";
import { HealthStatus } from "../components/HealthStatus";

export const BRAND = "unlisted";
const DEFAULT_DOMAIN = "unlistd.xyz";

export type AsideKind = "register" | "login" | "recover" | "none";

interface AsideContent {
  headline: string;
  label: string;
  title: string;
  items: string[];
  notes: string[];
}

/** Right-panel copy. Only facts about the free account as it exists today; when in doubt a claim stays out. */
function asideContent(kind: Exclude<AsideKind, "none">, domain: string): AsideContent {
  switch (kind) {
    case "register":
      return {
        headline: "A mailbox that asks for nothing.",
        label: "Free account",
        title: `Your address at @${domain}`,
        items: [
          `Free mailbox at @${domain}`,
          "250 MB of storage",
          "No phone number or personal data needed",
          "12-word recovery phrase that only you hold",
          "No trackers, no ads, no third-party scripts",
        ],
        notes: ["There is no paid tier and nothing to subscribe to."],
      };
    case "login":
      return {
        headline: "Welcome back.",
        label: "Private by default",
        title: "Your mail, without the tracking",
        items: [
          "No trackers, no ads, no third-party scripts",
          "Two-factor sign-in with an authenticator app",
          "Forgot your password? Your 12-word phrase gets you back in",
        ],
        notes: ["Sign in from any browser. Nothing to install."],
      };
    case "recover":
      return {
        headline: "Locked out? You are not stuck.",
        label: "Account recovery",
        title: "Back in with your 12 words",
        items: [
          "Your recovery phrase is the only key we accept",
          "Every other session is signed out when you reset",
          "You get a new phrase and the old one stops working",
        ],
        notes: ["We can't reset a password or recover a lost phrase for you."],
      };
  }
}

function BrandMark() {
  return <Brand size={20} />;
}

function Aside({ kind, domain }: { kind: Exclude<AsideKind, "none">; domain: string }) {
  const c = asideContent(kind, domain);
  return (
    <aside aria-label={`About ${BRAND}`} className="auth-aside hidden min-h-0 overflow-y-auto lg:flex lg:flex-col lg:justify-center lg:px-14 xl:px-20">
      <div className="mx-auto w-full max-w-[30rem] py-12">
        <p className="m-0 mb-8 text-[2.5rem] font-semibold leading-[1.04] tracking-[-0.04em] text-[var(--aside-fg)] xl:text-[3.25rem]">
          {c.headline}
        </p>
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: DURATION.slow, ease: EASE_OUT, delay: 0.05 }}
          className="auth-aside-card rounded-[16px] p-7"
        >
          <p className="m-0 mb-2 font-mono text-[0.6875rem] font-medium uppercase tracking-[0.12em] text-[var(--aside-accent)]">
            {c.label}
          </p>
          <h2 className="m-0 mb-5 text-xl font-semibold tracking-[-0.02em] text-[var(--aside-fg)]">{c.title}</h2>
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {c.items.map((item) => (
              <li key={item} className="flex items-start gap-3 text-sm text-[var(--aside-fg)]">
                <Check size={16} weight="bold" aria-hidden="true" className="mt-px shrink-0 text-[var(--aside-accent)]" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </motion.div>
        {c.notes.map((n) => (
          <p key={n} className="m-0 mt-5 text-sm text-[var(--aside-muted)]">
            {n}
          </p>
        ))}
      </div>
    </aside>
  );
}

/**
 * Frame shared by the public screens: a form column on the left (brand, centred form, footer) and an
 * information panel on the right that is hidden below the `lg` breakpoint. There is no theme toggle:
 * the app has no theme setting yet, so the shell follows the tokens (dark, or the system preference).
 */
export function AuthShell({
  children,
  width = "25rem",
  aside = "none",
  domain = DEFAULT_DOMAIN,
}: {
  children: ReactNode;
  width?: string;
  aside?: AsideKind;
  domain?: string;
}) {
  return (
    <MotionConfig reducedMotion="user">
      <div className="frame-shell">
       <div className="frame-shell-inner">
        <div className="ambient-static" aria-hidden="true" />
      <div className={`grid h-full ${aside === "none" ? "grid-cols-1" : "grid-cols-1 lg:grid-cols-2"}`}>
        <div className="flex min-h-0 min-w-0 flex-col overflow-y-auto">
          <header className="flex shrink-0 items-center justify-between px-6 py-6 sm:px-10">
            <BrandMark />
          </header>
          <main className="flex flex-1 items-center justify-center px-5 py-6 sm:px-8">
            <motion.div
              className="w-full"
              style={{ maxWidth: width }}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: DURATION.base, ease: EASE_OUT }}
            >
              {children}
            </motion.div>
          </main>
          <footer className="flex shrink-0 flex-col items-center gap-1.5 px-6 py-5 font-mono text-[0.6875rem] text-fg-3">
            <span>
              © {BRAND} {new Date().getFullYear()}
            </span>
            <HealthStatus />
          </footer>
        </div>
        {aside !== "none" && <Aside kind={aside} domain={domain} />}
      </div>
       </div>
      </div>
    </MotionConfig>
  );
}

/** Heading block: display title, optional sub-line, thin divider. */
export function AuthHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <>
      <h1 className="m-0 mb-2 text-[2rem] font-semibold leading-[1.08] tracking-[-0.035em] text-fg">{title}</h1>
      {children && <p className="m-0 text-sm text-fg-3">{children}</p>}
      <hr className="my-7 h-px border-0 bg-line" />
    </>
  );
}

export function LinkButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-sm bg-transparent p-0 text-sm text-accent underline-offset-2 hover:underline"
    >
      {children}
    </button>
  );
}

/** Accent link used in the auth screens. */
export const linkClass = "rounded-sm text-accent underline-offset-2 hover:underline";

/** Primary button on the auth screens: 40px, 8px radius. `!` wins over the shared Button sizing. */
export const authButtonClass = "h-11! w-full rounded-[10px]! text-[0.9375rem]!";
