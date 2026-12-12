/**
 * Permissions of a mailbox's own API key: JMAP mail over HTTP only. No IMAP, POP3, DAV, Sieve and no
 * SearchSnippet (F-05). Mirrors `MAILBOX_PERMISSIONS` in infrastructure/stalwart/common.mjs; a key can only carry
 * permissions its minter holds, so this list must stay a subset of the mailbox role.
 */
const crud = (prefix: string, ops: readonly string[]): string[] => ops.map((op) => `${prefix}${op}`);

export const MAILBOX_KEY_PERMISSIONS: readonly string[] = [
  "authenticate",
  "emailSend",
  "emailReceive",
  "jmapCoreEcho",
  ...crud("jmapMailbox", ["Get", "Changes", "Query", "QueryChanges", "Create", "Update", "Destroy"]),
  "jmapThreadGet",
  "jmapThreadChanges",
  ...crud("jmapEmail", ["Get", "Changes", "Query", "QueryChanges", "Create", "Update", "Destroy", "Import", "Parse"]),
  ...crud("jmapIdentity", ["Get", "Changes", "Create", "Update", "Destroy"]),
  ...crud("jmapEmailSubmission", ["Get", "Changes", "Query", "QueryChanges", "Create", "Update", "Destroy"]),
  "jmapBlobGet",
  "jmapBlobUpload",
  "jmapBlobLookup",
  ...crud("jmapPushSubscription", ["Get", "Create", "Update", "Destroy"]),
  ...crud("jmapQuota", ["Get", "Changes", "Query", "QueryChanges"]),
  // Self-service at-rest key registration (Q-02 in docs/THREAT_MODEL.md).
  ...crud("sysPublicKey", ["Get", "Create", "Update", "Destroy", "Query"]),
  "sysAccountSettingsGet",
  "sysAccountSettingsUpdate",
];

/** Extra permission the mailbox role needs so the mailbox can mint its own key once. */
export const API_KEY_MINT_PERMISSION = "sysApiKeyCreate";
