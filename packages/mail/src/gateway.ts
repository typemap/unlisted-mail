// JMAP gateway core (ARCH §5, F-04). Pure: validates one browser JMAP request against an allowlist and per-method
// schemas, rewrites opaque mailbox ids to Stalwart account ids and returns either a safe request or a typed rejection.
// No network, no I/O. Everything not explicitly allowed is rejected.
import { isAddrSpec, normalizeAddrSpec } from "./addr-spec.js";
import { z } from "zod";
import { checkEmailCreate, checkEmailUpdate } from "./email-objects.js";

export const JMAP_CAPABILITIES = {
  core: "urn:ietf:params:jmap:core",
  mail: "urn:ietf:params:jmap:mail",
  submission: "urn:ietf:params:jmap:submission",
} as const;

const ALLOWED_USING: ReadonlySet<string> = new Set(Object.values(JMAP_CAPABILITIES));

/** method -> capability it needs. This is also the method allowlist. NO SearchSnippet/get, NO x:* methods. */
const METHOD_CAPABILITY: Readonly<Record<string, string>> = {
  "Mailbox/get": JMAP_CAPABILITIES.mail,
  "Mailbox/query": JMAP_CAPABILITIES.mail,
  "Mailbox/changes": JMAP_CAPABILITIES.mail,
  "Mailbox/set": JMAP_CAPABILITIES.mail,
  "Email/get": JMAP_CAPABILITIES.mail,
  "Email/query": JMAP_CAPABILITIES.mail,
  "Email/changes": JMAP_CAPABILITIES.mail,
  "Email/queryChanges": JMAP_CAPABILITIES.mail,
  "Email/set": JMAP_CAPABILITIES.mail,
  "Thread/get": JMAP_CAPABILITIES.mail,
  "Thread/changes": JMAP_CAPABILITIES.mail,
  "Identity/get": JMAP_CAPABILITIES.submission,
  "EmailSubmission/set": JMAP_CAPABILITIES.submission,
  "EmailSubmission/get": JMAP_CAPABILITIES.submission,
};

export const GATEWAY_LIMITS = {
  maxMethodCalls: 16,
  maxQueryLimit: 200,
  maxIds: 200,
  maxSetObjects: 100,
  maxProperties: 100,
  maxBodyValueBytes: 1_048_576,
  maxRecipients: 100,
  /** Recipients per mailbox in ONE request, all submissions together. */
  maxRecipientsPerRequest: 50,
  maxFilterDepth: 6,
  maxFilterNodes: 50,
} as const;

export type RejectionCode =
  | "invalid_request"
  | "capability_not_allowed"
  | "capability_missing"
  | "too_many_calls"
  | "duplicate_call_id"
  | "method_not_allowed"
  | "invalid_arguments"
  | "unknown_account"
  | "limit_exceeded"
  | "invalid_back_reference"
  | "cross_account_reference"
  | "acl_property_forbidden"
  | "header_property_forbidden"
  | "duplicate_creation_id"
  | "too_many_recipients"
  | "sender_not_allowed";

export interface GatewayRejection {
  code: RejectionCode;
  /** Safe to show to the client: never echoes request values. */
  message: string;
  /** Index of the offending method call, when applicable. */
  callIndex?: number;
}

export type MethodCall = [method: string, args: Record<string, unknown>, callId: string];

export interface JmapRequest {
  using: string[];
  methodCalls: MethodCall[];
}

export interface GatewayOptions {
  /** Opaque mailbox id -> Stalwart account id, for the mailboxes the caller owns. */
  accountMap: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Addresses (mailbox + aliases of the owned mailboxes) allowed as EmailSubmission envelope `mailFrom`, for any account. */
  allowedFromAddresses?: readonly string[];
  /**
   * Stricter per-account form: opaque mailbox id -> the addresses (that mailbox + its aliases) allowed as `mailFrom`
   * when the submission is made on that account. When present it takes precedence; an account with no entry may send nothing.
   */
  allowedFromByMailbox?: Readonly<Record<string, readonly string[]>>;
}

export type GatewayResult =
  | { ok: true; request: JmapRequest; /** Distinct Stalwart account ids the request touches, in first-use order. */ accountIds: string[] }
  | { ok: false; rejection: GatewayRejection };

// ---------------------------------------------------------------------------------------------------------------
// Schemas

const id = z.string().min(1).max(255);
const idList = z.array(id).max(GATEWAY_LIMITS.maxIds);
const properties = z.array(z.string().min(1).max(255)).max(GATEWAY_LIMITS.maxProperties);
const state = z.string().min(1).max(255);
const limit = z.number().int().min(0).max(GATEWAY_LIMITS.maxQueryLimit);
const maxChanges = z.number().int().min(1).max(GATEWAY_LIMITS.maxQueryLimit);

function jsonShape(maxDepth: number, maxNodes: number): (v: unknown) => boolean {
  return (value) => {
    let nodes = 0;
    const walk = (v: unknown, depth: number): boolean => {
      if (depth > maxDepth || ++nodes > maxNodes) return false;
      if (Array.isArray(v)) return v.every((x) => walk(x, depth + 1));
      if (typeof v === "object" && v !== null) return Object.values(v).every((x) => walk(x, depth + 1));
      return true;
    };
    return walk(value, 0);
  };
}

const filter = z.record(z.string(), z.unknown()).refine(jsonShape(GATEWAY_LIMITS.maxFilterDepth, GATEWAY_LIMITS.maxFilterNodes), "filter too complex");
const sort = z
  .array(z.record(z.string(), z.unknown()).refine(jsonShape(2, 10), "sort too complex"))
  .max(10);

const setObjects = z
  .record(z.string(), z.record(z.string(), z.unknown()))
  .refine((o) => Object.keys(o).length <= GATEWAY_LIMITS.maxSetObjects, "too many objects");

const base = { accountId: id };

/** `ids: null` (everything) is only accepted for the small, bounded collections (mailboxes, identities). */
const getArgs = (extra: z.ZodRawShape = {}, allowAll = false) =>
  z.strictObject({ ...base, ids: allowAll ? idList.nullable() : idList, properties: properties.optional(), ...extra });

const queryArgs = (extra: z.ZodRawShape = {}) =>
  z.strictObject({
    ...base,
    filter: filter.optional(),
    sort: sort.optional(),
    position: z.number().int().optional(),
    anchor: id.optional(),
    anchorOffset: z.number().int().optional(),
    limit,
    calculateTotal: z.boolean().optional(),
    ...extra,
  });

const changesArgs = z.strictObject({ ...base, sinceState: state, maxChanges: maxChanges.optional(), properties: properties.optional() });

const setCommon = {
  ...base,
  ifInSameState: state.optional(),
  create: setObjects.optional(),
  update: setObjects.optional(),
  destroy: idList.optional(),
};

// Properties that expose sharing / ACLs (and server-set rights) must never be written through the gateway.
const FORBIDDEN_MAILBOX_PROPS: ReadonlySet<string> = new Set(["shareWith", "acl", "myRights", "rights", "permissions", "isShared"]);

const schemas: Readonly<Record<string, z.ZodType<Record<string, unknown>>>> = {
  "Mailbox/get": getArgs({}, true),
  "Mailbox/query": queryArgs({ sortAsTree: z.boolean().optional(), filterAsTree: z.boolean().optional() }),
  "Mailbox/changes": changesArgs,
  "Mailbox/set": z.strictObject({ ...setCommon, onDestroyRemoveEmails: z.boolean().optional() }),
  "Email/get": getArgs({
    bodyProperties: properties.optional(),
    fetchTextBodyValues: z.boolean().optional(),
    fetchHTMLBodyValues: z.boolean().optional(),
    fetchAllBodyValues: z.boolean().optional(),
    maxBodyValueBytes: z.number().int().min(0).max(GATEWAY_LIMITS.maxBodyValueBytes).optional(),
  }),
  "Email/query": queryArgs({ collapseThreads: z.boolean().optional() }),
  "Email/changes": changesArgs,
  "Email/queryChanges": z.strictObject({
    ...base,
    filter: filter.optional(),
    sort: sort.optional(),
    sinceQueryState: state,
    maxChanges: maxChanges.optional(),
    upToId: id.optional(),
    calculateTotal: z.boolean().optional(),
    collapseThreads: z.boolean().optional(),
  }),
  "Email/set": z.strictObject(setCommon),
  "Thread/get": z.strictObject({ ...base, ids: idList }),
  "Thread/changes": z.strictObject({ ...base, sinceState: state, maxChanges: maxChanges.optional() }),
  "Identity/get": getArgs({}, true),
  "EmailSubmission/get": getArgs(),
  "EmailSubmission/set": z.strictObject({
    ...setCommon,
    onSuccessUpdateEmail: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    onSuccessDestroyEmail: z.array(z.string().max(255)).max(GATEWAY_LIMITS.maxSetObjects).optional(),
  }),
};

/** Arguments that may be given as a back-reference (`#name`). Everything else must be a literal value. */
const REFERENCEABLE: ReadonlySet<string> = new Set(["ids", "destroy", "properties"]);

const backReference = z.strictObject({ resultOf: z.string().min(1).max(255), name: z.string().min(1).max(64), path: z.string().min(1).max(255) });

const addrSpec = z.string().refine(isAddrSpec, "not a valid addr-spec");

const submissionCreate = z.strictObject({
  identityId: id,
  emailId: id,
  envelope: z.strictObject({
    mailFrom: z.strictObject({ email: addrSpec, parameters: z.null().optional() }),
    rcptTo: z.array(z.strictObject({ email: addrSpec, parameters: z.null().optional() })).min(1).max(GATEWAY_LIMITS.maxRecipients),
  }),
  sendAt: z.string().max(40).optional(),
});

const requestShape = z.strictObject({
  using: z.array(z.string().max(255)).min(1).max(10),
  methodCalls: z.array(z.tuple([z.string().max(64), z.record(z.string(), z.unknown()), z.string().min(1).max(255)])),
});

// ---------------------------------------------------------------------------------------------------------------
// Validation

const reject = (code: RejectionCode, message: string, callIndex?: number): GatewayResult => ({
  ok: false,
  rejection: { code, message, ...(callIndex === undefined ? {} : { callIndex }) },
});

/** Allowed-sender lists are configuration (trimmed once); user input is already an exact addr-spec and is only lower-cased. */
const normalizeAddress = (a: string): string => a.trim().toLowerCase();

function firstPathSegment(key: string): string {
  return key.split("/", 1)[0] ?? key;
}

export function validateJmapRequest(input: unknown, options: GatewayOptions): GatewayResult {
  const accounts =
    options.accountMap instanceof Map ? options.accountMap : new Map(Object.entries(options.accountMap as Record<string, string>));
  const allowedFromAll = new Set((options.allowedFromAddresses ?? []).map(normalizeAddress));
  const allowedFromFor = (opaqueId: string): ReadonlySet<string> => {
    const byMailbox = options.allowedFromByMailbox;
    if (!byMailbox) return allowedFromAll;
    const own = Object.hasOwn(byMailbox, opaqueId) ? byMailbox[opaqueId] : undefined;
    return new Set((own ?? []).map(normalizeAddress));
  };

  // Cheap structural bound first, so a huge array is rejected before it is parsed deeply.
  if (typeof input === "object" && input !== null && Array.isArray((input as { methodCalls?: unknown }).methodCalls)) {
    if ((input as { methodCalls: unknown[] }).methodCalls.length > GATEWAY_LIMITS.maxMethodCalls) {
      return reject("too_many_calls", `At most ${GATEWAY_LIMITS.maxMethodCalls} method calls per request`);
    }
  }

  const parsed = requestShape.safeParse(input);
  if (!parsed.success) return reject("invalid_request", "Malformed JMAP request");
  const { using, methodCalls } = parsed.data;
  if (methodCalls.length === 0) return reject("invalid_request", "No method calls");

  const usingSet = new Set(using);
  if (usingSet.size !== using.length) return reject("invalid_request", "Duplicate capability in using");
  for (const cap of using) {
    if (!ALLOWED_USING.has(cap)) return reject("capability_not_allowed", "Capability not allowed");
  }

  const seen = new Map<string, { index: number; method: string; opaqueAccountId: string }>();
  const creationIds = new Set<string>();
  const recipientsByAccount = new Map<string, number>();
  const out: MethodCall[] = [];
  const accountIds: string[] = [];

  for (const [index, call] of methodCalls.entries()) {
    const [method, rawArgs, callId] = call;
    const capability = Object.hasOwn(METHOD_CAPABILITY, method) ? METHOD_CAPABILITY[method] : undefined;
    const schema = Object.hasOwn(schemas, method) ? schemas[method] : undefined;
    if (capability === undefined || schema === undefined) return reject("method_not_allowed", "Method not allowed", index);
    if (!usingSet.has(capability)) return reject("capability_missing", "Method needs a capability that is not in using", index);
    if (seen.has(callId)) return reject("duplicate_call_id", "Duplicate method call id", index);

    // Split off back-references ("#ids") before schema validation; they are checked separately.
    const literal: Record<string, unknown> = {};
    const refs: [string, unknown][] = [];
    for (const [key, value] of Object.entries(rawArgs)) {
      if (key.startsWith("#")) refs.push([key.slice(1), value]);
      else literal[key] = value;
    }

    const opaque = literal["accountId"];
    if (typeof opaque !== "string") return reject("invalid_arguments", "accountId is required", index);
    const stalwartId = accounts.get(opaque);
    if (stalwartId === undefined) return reject("unknown_account", "Unknown mailbox", index);

    for (const [name, value] of refs) {
      if (!REFERENCEABLE.has(name)) return reject("invalid_back_reference", "Back-reference not allowed for this argument", index);
      if (Object.hasOwn(literal, name)) return reject("invalid_arguments", "Argument given both literally and as a back-reference", index);
      const ref = backReference.safeParse(value);
      if (!ref.success) return reject("invalid_back_reference", "Malformed back-reference", index);
      const target = seen.get(ref.data.resultOf);
      if (!target) return reject("invalid_back_reference", "Back-reference must point to an earlier call in this request", index);
      if (target.method !== ref.data.name) return reject("invalid_back_reference", "Back-reference method name mismatch", index);
      if (target.opaqueAccountId !== opaque) return reject("cross_account_reference", "Back-reference crosses accounts", index);
    }

    // Required-by-schema args that were supplied as references must not fail validation for being absent.
    const refNames = new Set(refs.map(([n]) => n));
    const forValidation = { ...literal };
    for (const name of refNames) forValidation[name] = [];
    const checked = schema.safeParse(forValidation);
    if (!checked.success) {
      // Distinguish the limit rule for a clearer rejection code; the message never echoes values.
      const limitIssue = checked.error.issues.some((i) => i.path[0] === "limit" || i.path[0] === "maxChanges" || i.path[0] === "maxBodyValueBytes" || i.code === "too_big");
      return reject(limitIssue ? "limit_exceeded" : "invalid_arguments", limitIssue ? "A size or limit constraint was exceeded" : "Invalid method arguments", index);
    }

    if (method === "Mailbox/set") {
      const bad = mailboxSetAclViolation(literal);
      if (bad) return reject("acl_property_forbidden", "Sharing and ACL properties cannot be set", index);
    }
    if (method === "Email/set" || method === "EmailSubmission/set") {
      const verdict = checkEmailObjects(method, literal);
      if (verdict === "header") return reject("header_property_forbidden", "Message headers cannot be set directly", index);
      if (verdict === "invalid") return reject("invalid_arguments", "Invalid email properties", index);
    }
    // A creation id names exactly one object in the whole request (a re-used id lets a later call replace what was checked).
    for (const creationId of creationIdsOf(method, literal)) {
      if (creationIds.has(creationId)) return reject("duplicate_creation_id", "A creation id may be used only once per request", index);
      creationIds.add(creationId);
    }
    if (method === "EmailSubmission/set") {
      const verdict = checkSubmission(literal, allowedFromFor(opaque));
      if (verdict === "invalid") return reject("invalid_arguments", "Invalid EmailSubmission", index);
      if (verdict === "sender") return reject("sender_not_allowed", "Envelope sender is not one of your addresses", index);
      const total = (recipientsByAccount.get(opaque) ?? 0) + recipientCount(literal);
      if (total > GATEWAY_LIMITS.maxRecipientsPerRequest) return reject("too_many_recipients", "Too many recipients in one request", index);
      recipientsByAccount.set(opaque, total);
    }

    const args: Record<string, unknown> = { ...rawArgs, accountId: stalwartId };
    seen.set(callId, { index, method, opaqueAccountId: opaque });
    if (!accountIds.includes(stalwartId)) accountIds.push(stalwartId);
    out.push([method, args, callId]);
  }

  return { ok: true, request: { using: [...using], methodCalls: out }, accountIds };
}

/** Allowlist checks for Email/set and onSuccessUpdateEmail. */
function checkEmailObjects(method: string, args: Record<string, unknown>): "ok" | "header" | "invalid" {
  let worst: "ok" | "invalid" = "ok";
  const note = (r: "ok" | "header" | "invalid"): boolean => {
    if (r === "invalid") worst = "invalid";
    return r === "header";
  };
  const each = (value: unknown, check: (o: unknown) => "ok" | "header" | "invalid"): boolean => {
    if (typeof value !== "object" || value === null) return false;
    return Object.values(value).some((o) => note(check(o)));
  };
  if (method === "Email/set") {
    if (each(args["create"], checkEmailCreate) || each(args["update"], checkEmailUpdate)) return "header";
  } else if (each(args["onSuccessUpdateEmail"], checkEmailUpdate)) {
    return "header";
  }
  return worst;
}

function creationIdsOf(method: string, args: Record<string, unknown>): string[] {
  const source = method.endsWith("/set") ? args["create"] : undefined;
  return typeof source === "object" && source !== null ? Object.keys(source) : [];
}

function recipientCount(args: Record<string, unknown>): number {
  const create = args["create"];
  if (typeof create !== "object" || create === null) return 0;
  let n = 0;
  for (const entry of Object.values(create)) {
    const rcpt = (entry as { envelope?: { rcptTo?: unknown } } | null)?.envelope?.rcptTo;
    if (Array.isArray(rcpt)) n += rcpt.length;
  }
  return n;
}

function mailboxSetAclViolation(args: Record<string, unknown>): boolean {
  const objects: Record<string, Record<string, unknown>>[] = [];
  for (const key of ["create", "update"] as const) {
    const value = args[key];
    if (typeof value === "object" && value !== null) objects.push(value as Record<string, Record<string, unknown>>);
  }
  for (const group of objects) {
    for (const obj of Object.values(group)) {
      for (const prop of Object.keys(obj)) {
        if (FORBIDDEN_MAILBOX_PROPS.has(firstPathSegment(prop))) return true;
      }
    }
  }
  return false;
}

/** Create entries need a literal envelope whose mailFrom is an allowed address; update/destroy are not restricted further. */
function checkSubmission(args: Record<string, unknown>, allowedFrom: ReadonlySet<string>): "ok" | "invalid" | "sender" {
  const create = args["create"];
  if (create === undefined) return "ok";
  if (typeof create !== "object" || create === null) return "invalid";
  for (const entry of Object.values(create)) {
    const parsed = submissionCreate.safeParse(entry);
    if (!parsed.success) return "invalid";
    if (!allowedFrom.has(normalizeAddrSpec(parsed.data.envelope.mailFrom.email))) return "sender";
  }
  return "ok";
}
