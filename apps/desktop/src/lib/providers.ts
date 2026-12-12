/** Fixed documentation links shown in the add-account flow. These are the providers' own official help pages. */
export interface ProviderHelp {
  name: string;
  label: string;
  url: string;
}

const HELP: Record<string, ProviderHelp> = {
  gmail: { name: "Google", label: "How to create a Google app password", url: "https://support.google.com/accounts/answer/185833" },
  outlook: { name: "Microsoft", label: "How to create a Microsoft app password", url: "https://support.microsoft.com/account-billing/manage-app-passwords-for-two-step-verification-d6dc8c6d-4bf7-4851-ad95-6d07799387e4" },
  yahoo: { name: "Yahoo", label: "How to create a Yahoo app password", url: "https://help.yahoo.com/kb/SLN15241.html" },
  icloud: { name: "Apple", label: "How to create an app-specific password", url: "https://support.apple.com/102654" },
  fastmail: { name: "Fastmail", label: "How to create a Fastmail app password", url: "https://www.fastmail.help/hc/en-us/articles/360058752854" },
};

const DOMAIN: Record<string, string> = {
  "gmail.com": "gmail",
  "googlemail.com": "gmail",
  "outlook.com": "outlook",
  "hotmail.com": "outlook",
  "live.com": "outlook",
  "msn.com": "outlook",
  "yahoo.com": "yahoo",
  "icloud.com": "icloud",
  "me.com": "icloud",
  "fastmail.com": "fastmail",
};

export function providerKey(email: string): string | null {
  return DOMAIN[email.split("@")[1]?.toLowerCase() ?? ""] ?? null;
}

export function helpFor(email: string): ProviderHelp | null {
  const k = providerKey(email);
  return k ? (HELP[k] ?? null) : null;
}

export const PROVIDER_LABEL: Record<string, string> = {
  gmail: "Gmail",
  outlook: "Outlook",
  yahoo: "Yahoo",
  icloud: "iCloud",
  fastmail: "Fastmail",
  unlisted: "unlisted",
  custom: "IMAP",
};
