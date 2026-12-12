import type { OAuthProvider } from "../ipc/types";

/** Official multicolour Google "G". Inline so nothing is fetched from Google. */
export function GoogleMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false" className="shrink-0">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

/** Microsoft four-square logo. */
export function MicrosoftMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 21 21" aria-hidden="true" focusable="false" className="shrink-0">
      <rect x="1" y="1" width="9" height="9" fill="#F25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
      <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
      <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
    </svg>
  );
}

export const OAUTH_NAME: Record<OAuthProvider, string> = { google: "Google", microsoft: "Microsoft" };

/** "Google" or "Microsoft" for an account that signs in with OAuth. */
export function oauthName(account: { provider: string }): string {
  return account.provider === "outlook" ? "Microsoft" : "Google";
}

export function ProviderMark({ provider, size }: { provider: OAuthProvider; size?: number }) {
  return provider === "google" ? <GoogleMark {...(size ? { size } : {})} /> : <MicrosoftMark {...(size ? { size } : {})} />;
}

/** "Sign in with Google" / "Sign in with Microsoft", styled per each provider's branding guidelines. */
export function OAuthButton({ provider, onClick, disabled, label }: { provider: OAuthProvider; onClick: () => void; disabled?: boolean; label?: string }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={`oauth-btn oauth-btn--${provider}`}>
      <ProviderMark provider={provider} />
      <span>{label ?? `Sign in with ${OAUTH_NAME[provider]}`}</span>
    </button>
  );
}
