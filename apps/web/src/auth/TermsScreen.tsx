import { AuthHeader, AuthShell, linkClass } from "./AuthShell";
import { goToLogin } from "./useHashRoute";

/** Plain-language terms shown from the sign-up form. Static text, no network. */
export function TermsScreen() {
  return (
    <AuthShell width="34rem">
      <AuthHeader title="Terms of use">The short version of what we expect and what we promise.</AuthHeader>

      <section className="mb-5">
        <h2 className="m-0 mb-1.5 text-sm font-semibold text-fg">Acceptable use</h2>
        <ul className="m-0 flex list-disc flex-col gap-1.5 pl-5 text-sm text-fg-2">
          <li>Do not send spam or unsolicited bulk mail.</li>
          <li>Do not use the service for illegal content, fraud, phishing or harassment.</li>
          <li>We may limit or close an account that is used for abuse, with or without notice.</li>
        </ul>
      </section>

      <section className="mb-5">
        <h2 className="m-0 mb-1.5 text-sm font-semibold text-fg">Privacy</h2>
        <ul className="m-0 flex list-disc flex-col gap-1.5 pl-5 text-sm text-fg-2">
          <li>We do not ask for, and do not store, an email address or phone number to create your account.</li>
          <li>The web app loads no third-party scripts and no trackers.</li>
        </ul>
      </section>

      <section className="mb-6">
        <h2 className="m-0 mb-1.5 text-sm font-semibold text-fg">Recovery</h2>
        <ul className="m-0 flex list-disc flex-col gap-1.5 pl-5 text-sm text-fg-2">
          <li>Your 12-word recovery phrase is the only way to regain access if you forget your password.</li>
          <li>We cannot reset your password or recover a lost phrase. Keep it somewhere safe and private.</li>
        </ul>
      </section>

      <a href="#/" onClick={(e) => (e.preventDefault(), goToLogin())} className={`text-sm ${linkClass}`}>
        Back to sign in
      </a>
    </AuthShell>
  );
}
