import { MAX_LIMIT } from "./client";
import { filterMsgIds } from "./msgId";
import type { BackReference, EmailAddress, EmailFilter, EmailSort, Id, MethodCall, SubmissionCreate } from "./types";

/** Properties for list rows. Small on purpose: this is fetched for every message in the list. */
export const LIST_PROPERTIES = [
  "id",
  "threadId",
  "mailboxIds",
  "keywords",
  "from",
  "to",
  "subject",
  "receivedAt",
  "preview",
  "hasAttachment",
  "size",
] as const;

export const DETAIL_PROPERTIES = [
  ...LIST_PROPERTIES,
  "cc",
  "bcc",
  "replyTo",
  "sentAt",
  "messageId",
  "inReplyTo",
  "references",
  "attachments",
  "textBody",
  "htmlBody",
  "bodyValues",
  "header:content-type:asText",
  "header:authentication-results:asText:all",
  "header:received:asText:all",
] as const;

export const BODY_PROPERTIES = ["partId", "blobId", "size", "type", "name", "charset", "disposition", "cid"] as const;
export const MAX_BODY_BYTES = 1_048_576;

export const SORT_NEWEST: EmailSort[] = [{ property: "receivedAt", isAscending: false }];

export const KEYWORD = {
  seen: "$seen",
  flagged: "$flagged",
  draft: "$draft",
  answered: "$answered",
  forwarded: "$forwarded",
} as const;
export const IDEMPOTENCY_PREFIX = "$pm-idem-";

const ref = (resultOf: string, name: string, path: string): BackReference => ({ resultOf, name, path });

function clampLimit(limit: number): number {
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

// ---------------------------------------------------------------------------------------------------------------
// Reads

export const mailboxGet = (accountId: Id, callId: string): MethodCall => [
  "Mailbox/get",
  { accountId, ids: null, properties: ["id", "name", "parentId", "role", "sortOrder", "totalEmails", "unreadEmails"] },
  callId,
];

export const identityGet = (accountId: Id, callId: string): MethodCall => [
  "Identity/get",
  { accountId, ids: null, properties: ["id", "name", "email"] },
  callId,
];

/** Email state without transferring any message. */
export const emailState = (accountId: Id, callId: string): MethodCall => [
  "Email/get",
  { accountId, ids: [], properties: ["id"] },
  callId,
];

export interface PageRequest {
  filter?: EmailFilter | undefined;
  position: number;
  limit: number;
}

/** Email/query + Email/get linked by a back-reference. Call ids: `${tag}-q` and `${tag}-g`. */
export function queryAndGet(accountId: Id, tag: string, page: PageRequest): MethodCall[] {
  const args: Record<string, unknown> = {
    accountId,
    sort: SORT_NEWEST,
    position: Math.max(0, page.position),
    limit: clampLimit(page.limit),
  };
  if (page.filter) args["filter"] = page.filter;
  return [
    ["Email/query", args, `${tag}-q`],
    [
      "Email/get",
      { accountId, "#ids": ref(`${tag}-q`, "Email/query", "/ids"), properties: [...LIST_PROPERTIES] },
      `${tag}-g`,
    ],
  ];
}

export const emailQueryChanges = (
  accountId: Id,
  callId: string,
  sinceQueryState: string,
  filter?: EmailFilter,
): MethodCall => [
  "Email/queryChanges",
  {
    accountId,
    sort: SORT_NEWEST,
    sinceQueryState,
    maxChanges: MAX_LIMIT,
    ...(filter ? { filter } : {}),
  },
  callId,
];

export const emailChanges = (accountId: Id, callId: string, sinceState: string): MethodCall => [
  "Email/changes",
  { accountId, sinceState, maxChanges: 100 },
  callId,
];

/** Thread/get followed by the thread's emails (summary properties). Call ids: `${tag}-t`, `${tag}-g`. */
export function threadWithEmails(accountId: Id, tag: string, threadId: Id): MethodCall[] {
  return [
    ["Thread/get", { accountId, ids: [threadId] }, `${tag}-t`],
    [
      "Email/get",
      { accountId, "#ids": ref(`${tag}-t`, "Thread/get", "/list/*/emailIds"), properties: [...LIST_PROPERTIES] },
      `${tag}-g`,
    ],
  ];
}

export function emailDetailGet(accountId: Id, callId: string, ids: Id[]): MethodCall {
  return [
    "Email/get",
    {
      accountId,
      ids: ids.slice(0, MAX_LIMIT),
      properties: [...DETAIL_PROPERTIES],
      bodyProperties: [...BODY_PROPERTIES],
      fetchTextBodyValues: true,
      fetchHTMLBodyValues: true,
      maxBodyValueBytes: MAX_BODY_BYTES,
    },
    callId,
  ];
}

export function emailSummaryGet(accountId: Id, callId: string, ids: Id[]): MethodCall {
  return ["Email/get", { accountId, ids: ids.slice(0, MAX_LIMIT), properties: [...LIST_PROPERTIES] }, callId];
}

// ---------------------------------------------------------------------------------------------------------------
// Writes

export type EmailPatch = Record<string, unknown>;

export const emailUpdate = (accountId: Id, callId: string, patches: Record<Id, EmailPatch>): MethodCall => [
  "Email/set",
  { accountId, update: patches },
  callId,
];

export const emailDestroy = (accountId: Id, callId: string, ids: Id[]): MethodCall => [
  "Email/set",
  { accountId, destroy: ids },
  callId,
];

export const keywordPatch = (keyword: string, on: boolean): EmailPatch => ({ [`keywords/${keyword}`]: on ? true : null });
export const movePatch = (mailboxId: Id): EmailPatch => ({ mailboxIds: { [mailboxId]: true } });

// ---------------------------------------------------------------------------------------------------------------
// Composition and submission

export interface DraftContent {
  from: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string;
  text: string;
  /** null = plain text message. */
  html: string | null;
  attachments: { blobId: Id; type: string; name: string; size: number }[];
  inReplyTo: string[] | null;
  references: string[] | null;
}

/** The object for Email/set create. */
export function emailCreateObject(
  content: DraftContent,
  opts: { mailboxId: Id; keywords: Record<string, true>; includeBcc: boolean },
): Record<string, unknown> {
  const o: Record<string, unknown> = {
    mailboxIds: { [opts.mailboxId]: true },
    keywords: opts.keywords,
    from: [content.from],
    to: content.to,
    cc: content.cc,
    subject: content.subject,
    bodyValues: { text: { value: content.text }, ...(content.html !== null ? { html: { value: content.html } } : {}) },
    textBody: [{ partId: "text", type: "text/plain" }],
  };
  if (content.html !== null) o["htmlBody"] = [{ partId: "html", type: "text/html" }];
  if (opts.includeBcc && content.bcc.length) o["bcc"] = content.bcc;
  // The gateway rejects the whole request for a non-conforming msg-id (docs/API_MAIL.md, "Gateway rules"):
  // drop invalid items so the send succeeds with degraded threading.
  const inReplyTo = filterMsgIds(content.inReplyTo);
  const references = filterMsgIds(content.references);
  if (inReplyTo.length) o["inReplyTo"] = inReplyTo;
  if (references.length) o["references"] = references;
  if (content.attachments.length) {
    o["attachments"] = content.attachments.map((a) => ({
      blobId: a.blobId,
      // Server accepts only a bare `type/subtype`: drop parameters, fall back when malformed.
      type: bareMediaType(a.type),
      name: a.name,
      disposition: "attachment",
    }));
  }
  return o;
}

/** Autosave: create the new draft revision and destroy the previous one in the same call. */
export function saveDraftCall(
  accountId: Id,
  callId: string,
  content: DraftContent,
  draftsMailboxId: Id,
  previousDraftId: Id | null,
): MethodCall {
  const args: Record<string, unknown> = {
    accountId,
    create: {
      d: emailCreateObject(content, {
        mailboxId: draftsMailboxId,
        keywords: { [KEYWORD.draft]: true, [KEYWORD.seen]: true },
        includeBcc: true,
      }),
    },
  };
  if (previousDraftId) args["destroy"] = [previousDraftId];
  return ["Email/set", args, callId];
}

/** Literal envelope (contract rule): never a back-reference. Bcc recipients are in the envelope only. */
export function buildEnvelope(from: string, content: Pick<DraftContent, "to" | "cc" | "bcc">): SubmissionCreate["envelope"] {
  const seen = new Set<string>();
  const rcptTo: { email: string; parameters: null }[] = [];
  for (const a of [...content.to, ...content.cc, ...content.bcc]) {
    const key = a.email.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    rcptTo.push({ email: a.email.trim(), parameters: null });
  }
  return { mailFrom: { email: from, parameters: null }, rcptTo };
}

export interface SendInput {
  accountId: Id;
  content: DraftContent;
  identityId: Id;
  draftsMailboxId: Id;
  sentMailboxId: Id;
  idempotencyKey: string;
}

/**
 * Create the final message (with the idempotency keyword) and submit it in one request.
 * On success the server moves it from Drafts to Sent. The message headers carry no Bcc.
 * Call ids: `send-e` (Email/set) and `send-s` (EmailSubmission/set).
 */
export function sendCalls(i: SendInput): MethodCall[] {
  const keywords: Record<string, true> = {
    [KEYWORD.draft]: true,
    [KEYWORD.seen]: true,
    [`${IDEMPOTENCY_PREFIX}${i.idempotencyKey}`]: true,
  };
  return [
    [
      "Email/set",
      { accountId: i.accountId, create: { m: emailCreateObject(i.content, { mailboxId: i.draftsMailboxId, keywords, includeBcc: false }) } },
      "send-e",
    ],
    [
      "EmailSubmission/set",
      {
        accountId: i.accountId,
        create: {
          s: {
            identityId: i.identityId,
            emailId: "#m",
            envelope: buildEnvelope(i.content.from.email, i.content),
          },
        },
        onSuccessUpdateEmail: {
          "#s": {
            [`keywords/${KEYWORD.draft}`]: null,
            [`mailboxIds/${i.draftsMailboxId}`]: null,
            [`mailboxIds/${i.sentMailboxId}`]: true,
          },
        },
      },
      "send-s",
    ],
  ];
}

/** Bare lower-case type/subtype from a browser File type; parameters dropped; octet-stream when malformed. */
export function bareMediaType(t: string | undefined): string {
  const bare = (t ?? "").split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(bare) && bare.length <= 127 ? bare : "application/octet-stream";
}
