/** RFC 8620 / 8621 types, limited to what the client uses. Account ids are mailbox ids (docs/API_MAIL.md). */

export const CAP_CORE = "urn:ietf:params:jmap:core";
export const CAP_MAIL = "urn:ietf:params:jmap:mail";
export const CAP_SUBMISSION = "urn:ietf:params:jmap:submission";
export const USING = [CAP_CORE, CAP_MAIL, CAP_SUBMISSION] as const;

export type Id = string;
export type MethodCall = [method: string, args: Record<string, unknown>, callId: string];
export type MethodResponse = [method: string, args: Record<string, unknown>, callId: string];

export interface JmapRequest {
  using: string[];
  methodCalls: MethodCall[];
}
export interface JmapResponse {
  methodResponses: MethodResponse[];
  sessionState?: string;
}

/** Filtered session from GET /jmap/session. */
export interface JmapSession {
  accounts: Record<Id, { name: string; isPersonal: boolean }>;
  primaryAccounts: Record<string, Id>;
  capabilities: Record<string, unknown>;
}

export interface BackReference {
  resultOf: string;
  name: string;
  path: string;
}

export interface EmailAddress {
  name: string | null;
  email: string;
}

export type MailboxRole = "inbox" | "sent" | "drafts" | "archive" | "junk" | "trash" | "important" | "all" | (string & {});

export interface JmapMailbox {
  id: Id;
  name: string;
  parentId: Id | null;
  role: MailboxRole | null;
  sortOrder: number;
  totalEmails: number;
  unreadEmails: number;
}

export interface JmapIdentity {
  id: Id;
  name: string;
  email: string;
}

export interface BodyPart {
  partId: string | null;
  blobId: Id | null;
  size: number;
  type: string;
  name: string | null;
  charset?: string | null;
  disposition: string | null;
  cid: string | null;
  subParts?: BodyPart[];
}

export interface JmapEmail {
  id: Id;
  threadId: Id;
  mailboxIds: Record<Id, boolean>;
  keywords: Record<string, boolean>;
  from: EmailAddress[] | null;
  to: EmailAddress[] | null;
  cc: EmailAddress[] | null;
  bcc: EmailAddress[] | null;
  replyTo: EmailAddress[] | null;
  subject: string | null;
  receivedAt: string;
  sentAt: string | null;
  preview: string;
  hasAttachment: boolean;
  size: number;
  messageId: string[] | null;
  inReplyTo: string[] | null;
  references: string[] | null;
  attachments?: BodyPart[];
  textBody?: BodyPart[];
  htmlBody?: BodyPart[];
  bodyValues?: Record<string, { value: string; isTruncated: boolean; isEncodingProblem: boolean }>;
  /** Root Content-Type header text (for the OpenPGP structure check, F-16). */
  "header:content-type:asText"?: string | null;
  "header:authentication-results:asText:all"?: string[] | null;
  "header:received:asText:all"?: string[] | null;
}

export type EmailFilter =
  | {
      inMailbox?: Id;
      inMailboxOtherThan?: Id[];
      hasKeyword?: string;
      notKeyword?: string;
      hasAttachment?: boolean;
      text?: string;
      from?: string;
      subject?: string;
    }
  | { operator: "AND" | "OR" | "NOT"; conditions: EmailFilter[] };

export interface EmailSort {
  property: "receivedAt" | "sentAt" | "size" | "subject" | "from";
  isAscending: boolean;
}

export interface SetError {
  type: string;
  description?: string;
  properties?: string[];
}

export interface EmailSetResult {
  oldState: string | null;
  newState: string;
  created: Record<string, Partial<JmapEmail> & { id: Id }> | null;
  updated: Record<Id, unknown> | null;
  destroyed: Id[] | null;
  notCreated: Record<string, SetError> | null;
  notUpdated: Record<Id, SetError> | null;
  notDestroyed: Record<Id, SetError> | null;
}

export interface EmailQueryResult {
  accountId: Id;
  queryState: string;
  canCalculateChanges: boolean;
  position: number;
  ids: Id[];
  total?: number;
}

export interface EmailGetResult {
  accountId: Id;
  state: string;
  list: JmapEmail[];
  notFound: Id[];
}

export interface ChangesResult {
  accountId: Id;
  oldState: string;
  newState: string;
  hasMoreChanges: boolean;
  created: Id[];
  updated: Id[];
  destroyed: Id[];
}

export interface SubmissionCreate {
  identityId: Id;
  emailId: Id;
  envelope: {
    mailFrom: { email: string; parameters: null };
    rcptTo: { email: string; parameters: null }[];
  };
}

export interface UploadResult {
  blobId: Id;
  type: string;
  size: number;
}
