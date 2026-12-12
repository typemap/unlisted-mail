import { api } from "./client";
import type { MailboxInfo } from "../mail/store";

interface MailboxRow {
  id: string;
  address: string;
  displayName: string | null;
  quotaBytes: number | null;
  usedBytes: number | null;
  disabled?: boolean;
}

/** GET /mailboxes (docs/API_MAIL.md): the user's own mailboxes. */
export async function fetchMailboxes(signal?: AbortSignal): Promise<MailboxInfo[]> {
  const rows = await api<MailboxRow[]>("/mailboxes", { signal });
  return rows.map((r) => ({
    id: r.id,
    address: r.address,
    displayName: r.displayName,
    usedBytes: r.usedBytes ?? null,
    quotaBytes: r.quotaBytes ?? null,
  }));
}
