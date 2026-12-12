// JMAP gateway execution (ARCH §5, API_MAIL.md): validate -> submission guards (idempotency, budget) -> split per account ->
// forward each part with that mailbox's own key -> merge responses in the original order -> rewrite Stalwart account ids
// back to mailbox ids. The browser never sees a Stalwart account id, a key or a Stalwart error text.
//
// Two-phase submission: a request that contains `EmailSubmission/set` is forwarded in segments. Everything
// before the submission runs first; then the gateway reads the message Stalwart actually STORED (From and Sender headers,
// every instance) and only forwards the submission if exactly one From and at most one Sender exist and every address is
// one of the mailbox's own (headers are immutable in JMAP, so the check cannot be raced). `#creationId` references are
// resolved from the executed results, never from what the browser claimed it would create.
import { isAddrSpec, normalizeAddrSpec, parseMailboxHeaderValue } from "../addr-spec.js";
import { getSendThrottle, sha256, toHex, utf8 } from "@pm/auth";
import { StalwartError } from "../errors.js";
import { validateJmapRequest, type GatewayRejection, type JmapRequest, type MethodCall, type RejectionCode } from "../gateway.js";
import { createTransport, isRecord, JMAP_CORE, type MethodResponse, type Transport } from "../http.js";
import { MAX_HEADER_BLOCK_BYTES, findHeaderEnd, headerFromSenderOk, scanHeaderBlockValues } from "../header-scan.js";
import { BLOB_ID, isSafePathSegment } from "./blobs.js";
import { MailServiceError, type MailContext } from "./context.js";
import { loadGatewayMailboxes, unwrapMailboxKey, type GatewayMailbox } from "./mailboxes.js";
import {
  DEFAULT_DAILY_SEND_RECIPIENTS,
  DEFAULT_DAILY_USER_RECIPIENTS,
  claimSend,
  findIdempotencyKeyword,
  releaseSend,
  returnSendBudget,
  returnUserSendBudget,
  takeSendBudget,
  takeUserSendBudget,
  takePublicSendBudget,
  returnPublicSendBudget,
  DEFAULT_USER_DAILY_RCPT,
  DEFAULT_PUBLIC_DAILY_RCPT_GLOBAL,
  type SendClaim,
} from "./send-guard.js";

/** RFC 8620 §3.6.1 problem details, plus our `code` and `callIndex`. */
export interface JmapProblem {
  type: string;
  status: number;
  detail: string;
  code: string;
  callIndex?: number;
  limit?: string;
  /** Set on 429 answers; the route turns it into a `Retry-After` header. */
  retryAfterSeconds?: number;
}

export type JmapResult =
  | { ok: true; body: { methodResponses: MethodResponse[]; sessionState: string } }
  | { ok: false; problem: JmapProblem };

const NOT_REQUEST = "urn:ietf:params:jmap:error:notRequest";
const UNKNOWN_CAPABILITY = "urn:ietf:params:jmap:error:unknownCapability";
const LIMIT = "urn:ietf:params:jmap:error:limit";

const REJECTIONS: Record<RejectionCode, { type: string; status: number; limit?: string }> = {
  invalid_request: { type: NOT_REQUEST, status: 400 },
  capability_not_allowed: { type: UNKNOWN_CAPABILITY, status: 400 },
  capability_missing: { type: NOT_REQUEST, status: 400 },
  too_many_calls: { type: LIMIT, status: 400, limit: "maxCallsInRequest" },
  duplicate_call_id: { type: NOT_REQUEST, status: 400 },
  method_not_allowed: { type: NOT_REQUEST, status: 400 },
  invalid_arguments: { type: NOT_REQUEST, status: 400 },
  unknown_account: { type: NOT_REQUEST, status: 404 },
  limit_exceeded: { type: LIMIT, status: 400, limit: "maxObjectsInGet" },
  invalid_back_reference: { type: NOT_REQUEST, status: 400 },
  cross_account_reference: { type: NOT_REQUEST, status: 400 },
  acl_property_forbidden: { type: NOT_REQUEST, status: 403 },
  header_property_forbidden: { type: NOT_REQUEST, status: 403 },
  duplicate_creation_id: { type: NOT_REQUEST, status: 400 },
  too_many_recipients: { type: LIMIT, status: 400, limit: "maxRecipientsPerRequest" },
  sender_not_allowed: { type: NOT_REQUEST, status: 403 },
};

export function rejectionToProblem(r: GatewayRejection): JmapProblem {
  const m = REJECTIONS[r.code];
  return {
    type: m.type,
    status: m.status,
    detail: r.message,
    code: r.code,
    ...(r.callIndex === undefined ? {} : { callIndex: r.callIndex }),
    ...(m.limit ? { limit: m.limit } : {}),
  };
}

const problem = (code: string, status: number, detail: string, callIndex?: number, extra: Partial<JmapProblem> = {}): JmapResult => ({
  ok: false,
  problem: { type: NOT_REQUEST, status, detail, code, ...(callIndex === undefined ? {} : { callIndex }), ...extra },
});

// ---------------------------------------------------------------------------------------------------------------
// Fixed error texts: what Stalwart says in `description` is never passed on.

const ERROR_TEXT: Readonly<Record<string, string>> = {
  serverUnavailable: "The mail server is temporarily unavailable.",
  serverFail: "The mail server could not complete this call.",
  serverPartialFail: "The mail server completed only part of this call.",
  unknownMethod: "This method is not supported.",
  invalidArguments: "The arguments of this call are not valid.",
  invalidResultReference: "A result reference in this call could not be resolved.",
  forbidden: "This action is not allowed.",
  accountNotFound: "The mailbox was not found.",
  accountNotSupportedByMethod: "This mailbox does not support this method.",
  accountReadOnly: "This mailbox is read-only.",
  requestTooLarge: "The request is too large.",
  cannotCalculateChanges: "Changes cannot be calculated from that state.",
  stateMismatch: "The state does not match.",
  anchorNotFound: "The anchor was not found.",
  unsupportedSort: "This sort is not supported.",
  unsupportedFilter: "This filter is not supported.",
  tooManyChanges: "There are too many changes.",
  notFound: "The item was not found.",
  overQuota: "The mailbox is over its quota.",
  invalidPatch: "The patch is not valid.",
  willDestroy: "The item is being destroyed.",
  invalidProperties: "Some properties are not valid.",
  singleton: "Only one such item can exist.",
  tooLarge: "The item is too large.",
  rateLimit: "Too many requests. Try again later.",
  blobNotFound: "A referenced attachment was not found.",
  tooManyKeywords: "The message has too many keywords.",
  tooManyMailboxes: "The message is in too many folders.",
  invalidEmail: "The message is not valid.",
  tooManyRecipients: "The message has too many recipients.",
  noRecipients: "The message has no recipients.",
  invalidRecipients: "Some recipients are not valid.",
  forbiddenMailFrom: "You cannot send from this address.",
  forbiddenFrom: "The From address is not one of your addresses.",
  forbiddenToSend: "You are not allowed to send mail.",
  cannotUnsend: "This message can no longer be cancelled.",
  mailboxHasChild: "The folder still has sub-folders.",
  mailboxHasEmail: "The folder still has messages.",
};

const knownType = (t: unknown): string => (typeof t === "string" && Object.hasOwn(ERROR_TEXT, t) ? t : "serverFail");

const setError = (type: string, properties?: string[]): Record<string, unknown> => ({
  type,
  ...(properties ? { properties } : {}),
  description: ERROR_TEXT[type],
});

/** Method-level errors and per-object SetErrors keep their (known) `type`; every `description` is ours. */
export function sanitizeJmapResponse(response: MethodResponse): MethodResponse {
  const [name, args, callId] = response;
  if (name === "error") {
    const type = knownType(args["type"]);
    return ["error", { type, description: ERROR_TEXT[type] }, callId];
  }
  let out: Record<string, unknown> | undefined;
  for (const key of ["notCreated", "notUpdated", "notDestroyed"] as const) {
    const errors = args[key];
    if (!isRecord(errors)) continue;
    out ??= { ...args };
    out[key] = Object.fromEntries(
      Object.entries(errors).map(([id, err]) => {
        const type = knownType(isRecord(err) ? err["type"] : undefined);
        const props = isRecord(err) && Array.isArray(err["properties"]) ? err["properties"].filter((p): p is string => typeof p === "string").slice(0, 20) : undefined;
        return [id, setError(type, props)];
      }),
    );
  }
  return [name, out ?? args, callId];
}

/** JMAP response arguments that name an account (RFC 8620/8621). Nothing else may be rewritten. */
const ACCOUNT_ID_FIELDS = ["accountId", "fromAccountId", "toAccountId"] as const;

/**
 * Maps the Stalwart account id `from` to the opaque mailbox id `to` in the account-id fields of one method response.
 * Only those fields: Stalwart ids are short (production: "b", "c", "d"...) and collide with creation ids, mailbox ids
 * and other object ids, so a blanket string replacement corrupted responses (found on the first production send).
 */
function rewriteAccountId(value: unknown, from: string, to: string): unknown {
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = { ...value };
  for (const k of ACCOUNT_ID_FIELDS) if (out[k] === from) out[k] = to;
  return out;
}

/** Identity/get shows only addresses the Neon records allow as senders (a pending alias is not one yet). */
export function filterIdentities(response: MethodResponse, allowed: ReadonlySet<string>): MethodResponse {
  if (response[0] !== "Identity/get" || !Array.isArray(response[1]["list"])) return response;
  const list = response[1]["list"].filter((i) => isRecord(i) && typeof i["email"] === "string" && allowed.has(i["email"].trim().toLowerCase()));
  return [response[0], { ...response[1], list }, response[2]];
}

const serverFail = (callId: string): MethodResponse => ["error", { type: "serverFail", description: ERROR_TEXT["serverFail"] }, callId];

// ---------------------------------------------------------------------------------------------------------------
// Back-references and creation ids across segments

/** RFC 8620 §3.7 result reference path (`/list/*\/id`, `~0`/`~1` escapes). Returns undefined when the path does not resolve. */
export function resolvePointer(root: unknown, path: string): unknown {
  if (path === "") return root;
  if (!path.startsWith("/")) return undefined;
  const tokens = path.slice(1).split("/").map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
  const walk = (value: unknown, rest: string[]): unknown => {
    const [token, ...tail] = rest;
    if (token === undefined) return value;
    if (token === "*") {
      if (!Array.isArray(value)) return undefined;
      const mapped = value.map((v) => walk(v, tail));
      if (mapped.some((m) => m === undefined)) return undefined;
      return mapped.flatMap((m) => (Array.isArray(m) ? m : [m]));
    }
    if (Array.isArray(value)) return /^\d{1,6}$/.test(token) ? walk(value[Number(token)], tail) : undefined;
    if (isRecord(value) && Object.hasOwn(value, token)) return walk(value[token], tail);
    return undefined;
  };
  return walk(root, tokens);
}

const REFERENCE_ARGS = ["ids", "destroy", "properties"] as const;

/**
 * Prepares one call for forwarding when earlier calls of the same request already ran in another segment: their
 * back-references become literal values and their creation ids become real ids. References inside the same segment are left
 * for Stalwart. Returns an error response when a reference cannot be resolved.
 */
function prepareCall(call: MethodCall, results: ReadonlyMap<string, MethodResponse[]>, creation: ReadonlyMap<string, string>): { call: MethodCall } | { error: MethodResponse } {
  const [method, rawArgs, callId] = call;
  const args: Record<string, unknown> = { ...rawArgs };
  for (const name of REFERENCE_ARGS) {
    const ref = args[`#${name}`];
    if (!isRecord(ref) || typeof ref["resultOf"] !== "string") continue;
    const earlier = results.get(ref["resultOf"]);
    if (!earlier) continue; // same segment (or later: Stalwart reports it)
    const target = earlier.find((r) => r[0] === ref["name"]);
    const value = target && typeof ref["path"] === "string" ? resolvePointer(target[1], ref["path"]) : undefined;
    if (value === undefined) return { error: ["error", { type: "invalidResultReference", description: ERROR_TEXT["invalidResultReference"] }, callId] };
    delete args[`#${name}`];
    args[name] = value;
  }
  if (creation.size > 0) {
    const id = (s: string): string => (s.startsWith("#") ? (creation.get(s.slice(1)) ?? s) : s);
    const ids = (v: unknown): unknown => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? id(x) : x)) : v);
    const keys = (v: unknown): unknown => (isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [id(k), x])) : v);
    const inMailboxIds = (o: unknown): unknown => (isRecord(o) && isRecord(o["mailboxIds"]) ? { ...o, mailboxIds: keys(o["mailboxIds"]) } : o);
    const eachObject = (v: unknown, f: (o: unknown) => unknown): unknown => (isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, f(x)])) : v);
    if ("destroy" in args) args["destroy"] = ids(args["destroy"]);
    if ("ids" in args) args["ids"] = ids(args["ids"]);
    if ("create" in args && method !== "EmailSubmission/set") args["create"] = eachObject(args["create"], inMailboxIds);
    if ("update" in args) args["update"] = eachObject(keys(args["update"]), inMailboxIds);
    if ("emails" in args) args["emails"] = eachObject(args["emails"], inMailboxIds);
    if ("onSuccessUpdateEmail" in args) args["onSuccessUpdateEmail"] = keys(args["onSuccessUpdateEmail"]);
    if ("onSuccessDestroyEmail" in args) args["onSuccessDestroyEmail"] = ids(args["onSuccessDestroyEmail"]);
  }
  return { call: [method, args, callId] };
}

// ---------------------------------------------------------------------------------------------------------------
// Submission plans

export type DenyType = "forbiddenFrom" | "invalidProperties" | "serverFail";

interface EntryPlan {
  callId: string;
  creationKey: string;
  box: GatewayMailbox;
  recipients: number;
  emailId: string;
  /** ok: stored message already verified; verify: verify once the creating segment ran; denied: never forwarded. */
  state: "ok" | "verify" | "denied";
  deny?: DenyType;
  keyword: string | null;
  claim?: SendClaim;
  budgetTaken: boolean;
  userBudgetTaken?: boolean;
  publicBudgetTaken?: boolean;
  settled: boolean;
}

const planKey = (callId: string, creationKey: string): string => `${callId}\u0000${creationKey}`;

export type Stored = { kind: "ok"; keyword: string | null; fromOk: boolean; malformed: boolean } | { kind: "missing" } | { kind: "error" };

/** Why a stored message may not be submitted, or null when it may. */
export function storedDenial(stored: Stored): DenyType | null {
  if (stored.kind === "error") return "serverFail";
  if (stored.kind === "missing") return "invalidProperties";
  if (!stored.fromOk) return "forbiddenFrom";
  if (stored.malformed) return "invalidProperties";
  return null;
}

/**
 * Reads the start of the stored message (its blob) and returns the header block, at most MAX_HEADER_BLOCK_BYTES + a little.
 * Fails closed: any problem is a StalwartError, never "clean".
 */
async function readHeaderBlock(ctx: MailContext, key: string, box: GatewayMailbox, blobId: string): Promise<Uint8Array | "unsafe"> {
  if (!BLOB_ID.test(blobId) || !isSafePathSegment(blobId)) return "unsafe";
  const doFetch = ctx.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  let res: Response;
  try {
    res = await doFetch(
      `${ctx.stalwartUrl.replace(/\/+$/, "")}/jmap/download/${encodeURIComponent(box.stalwartAccountId)}/${encodeURIComponent(blobId)}/message.eml?accept=${encodeURIComponent("application/octet-stream")}`,
      { method: "GET", headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30_000), redirect: "manual" },
    );
  } catch (e) {
    throw new StalwartError("unreachable", "Stalwart is unreachable", {}, { cause: e });
  }
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    throw new StalwartError("http_error", `Stalwart returned HTTP ${res.status}`, { status: res.status });
  }
  const reader = res.body.getReader();
  let buf = new Uint8Array(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const next = new Uint8Array(buf.length + value.length);
      next.set(buf);
      next.set(value, buf.length);
      buf = next;
      if (findHeaderEnd(buf) !== -1 || buf.length > MAX_HEADER_BLOCK_BYTES + 4) break;
    }
  } catch (e) {
    throw new StalwartError("unreachable", "Stalwart is unreachable", {}, { cause: e });
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return buf;
}

/** From and Sender as instances: `header:X:asAddresses:all` is one entry per header field, each a list of addresses (groups flattened) or null. */
function addressesOk(instances: unknown, allowed: ReadonlySet<string>, min: number, max: number): boolean {
  if (!Array.isArray(instances) || instances.length < min || instances.length > max) return false;
  for (const instance of instances) {
    if (!Array.isArray(instance) || instance.length === 0) return false;
    for (const a of instance) {
      if (!isRecord(a) || !isAddrSpec(a["email"]) || !allowed.has(normalizeAddrSpec(a["email"]))) return false;
    }
  }
  return true;
}

/** Reads the message as Stalwart stored it. A transport failure is `error` (fail closed), never "allowed". */
export async function readStored(ctx: MailContext, transport: Transport, key: string, box: GatewayMailbox, emailId: string): Promise<Stored> {
  const allowed = new Set(box.fromAddresses.map((a) => a.trim().toLowerCase()));
  try {
    const [res] = await transport.jmap(
      `Bearer ${key}`,
      [["Email/get", { accountId: box.stalwartAccountId, ids: [emailId], properties: ["keywords", "blobId", "header:From:asAddresses:all", "header:Sender:asAddresses:all"] }, "v"]],
      [JMAP_CORE, "urn:ietf:params:jmap:mail"],
    );
    if (!res || res[0] !== "Email/get") return { kind: "error" };
    const list = Array.isArray(res[1]["list"]) ? res[1]["list"] : [];
    const email = list[0];
    if (!isRecord(email)) return { kind: "missing" };
    const fromOk = addressesOk(email["header:From:asAddresses:all"], allowed, 1, 1);
    const senderRaw = email["header:Sender:asAddresses:all"];
    const senderOk = senderRaw === null || senderRaw === undefined || (Array.isArray(senderRaw) && senderRaw.length === 0) || addressesOk(senderRaw, allowed, 0, 1);
    // The gateway's own scan of the raw header block (independent of Stalwart's parser): one From, at most one Sender, no
    // bare CR/LF, no control characters. A From/Sender violation counts as forbiddenFrom, anything else as malformed.
    const blobId = email["blobId"];
    let scanOk = true;
    let malformed = true;
    if (typeof blobId === "string") {
      const block = await readHeaderBlock(ctx, key, box, blobId);
      if (block !== "unsafe") {
        const scan = scanHeaderBlockValues(block);
        const okValue = (v: string): boolean => {
          const addr = parseMailboxHeaderValue(v);
          return addr !== null && allowed.has(addr);
        };
        scanOk = headerFromSenderOk(scan) && scan.fromValues.every(okValue) && scan.senderValues.every(okValue);
        malformed = scan.malformed;
      }
    }
    return { kind: "ok", keyword: findIdempotencyKeyword(email["keywords"]), fromOk: fromOk && senderOk && scanOk, malformed };
  } catch (e) {
    if (e instanceof StalwartError) return { kind: "error" };
    throw e;
  }
}

export async function sessionStateFor(mailboxIds: readonly string[]): Promise<string> {
  return toHex(await sha256(utf8([...mailboxIds].sort().join("|")))).slice(0, 16);
}

interface RunEnv {
  ctx: MailContext;
  transport: Transport;
  using: string[];
  plans: ReadonlyMap<string, EntryPlan>;
  settle(plan: EntryPlan): Promise<void>;
}

interface GroupResult {
  responses: Map<string, MethodResponse[]>;
  uncertain: Set<string>;
}

/** Creation ids -> real ids from the `created` maps of Email/set, Mailbox/set and EmailSubmission/set responses. */
function recordCreations(responses: readonly MethodResponse[], creation: Map<string, string>): void {
  for (const [, args] of responses) {
    const created = args["created"];
    if (!isRecord(created)) continue;
    for (const [creationId, obj] of Object.entries(created)) {
      if (isRecord(obj) && typeof obj["id"] === "string") creation.set(creationId, obj["id"]);
    }
  }
}

/** Runs the calls of ONE account in order, in segments that end at every submission with creates. */
async function runGroup(env: RunEnv, box: GatewayMailbox, calls: readonly MethodCall[]): Promise<GroupResult> {
  const { ctx, transport } = env;
  const results = new Map<string, MethodResponse[]>();
  const uncertain = new Set<string>();
  const creation = new Map<string, string>();
  let dead = false;
  let keyPromise: Promise<string> | undefined;
  const key = (): Promise<string> => (keyPromise ??= unwrapMailboxKey(ctx, box.id));

  const forward = async (segment: MethodCall[]): Promise<void> => {
    if (segment.length === 0) return;
    const send: MethodCall[] = [];
    for (const call of segment) {
      const prepared = prepareCall(call, results, creation);
      if ("error" in prepared) results.set(call[2], [prepared.error]);
      else send.push(prepared.call);
    }
    if (send.length === 0) return;
    if (dead) {
      for (const [, , callId] of send) results.set(callId, [serverFail(callId)]);
      return;
    }
    try {
      const responses = await transport.jmap(`Bearer ${await key()}`, send, env.using);
      for (const r of responses) results.set(r[2], [...(results.get(r[2]) ?? []), r]);
      recordCreations(responses, creation);
    } catch (e) {
      if (!(e instanceof StalwartError) && !(e instanceof MailServiceError)) throw e;
      dead = true;
      for (const [, , callId] of send) {
        results.set(callId, [serverFail(callId)]);
        if (e instanceof StalwartError && e.code === "timeout") uncertain.add(callId);
      }
    }
  };

  const submission = async (method: string, args: Record<string, unknown>, create: Record<string, unknown>, callId: string): Promise<void> => {
    const forwardCreate: Record<string, unknown> = {};
    const denied: Record<string, Record<string, unknown>> = {};
    for (const [creationKey, entry] of Object.entries(create)) {
      const plan = env.plans.get(planKey(callId, creationKey));
      if (!plan || !isRecord(entry)) {
        denied[creationKey] = setError("invalidProperties");
        continue;
      }
      if (plan.state === "verify" || plan.state === "ok") {
        // Verify the stored message immediately before forwarding, for a message created in this request AND for a real id
        // Header block scan + parsed addresses + the idempotency keyword the claim was taken for.
        const realId = plan.state === "verify" ? creation.get(plan.emailId.slice(1)) : plan.emailId;
        if (!realId || dead) {
          plan.state = "denied";
          plan.deny = dead ? "serverFail" : "invalidProperties";
        } else {
          const stored = await readStored(ctx, transport, await key(), box, realId);
          const denial = storedDenial(stored);
          if (denial) Object.assign(plan, { state: "denied", deny: denial });
          else if (stored.kind !== "ok" || stored.keyword === null || stored.keyword !== plan.keyword) Object.assign(plan, { state: "denied", deny: "invalidProperties" });
          else plan.state = "ok";
          if (plan.state === "ok") forwardCreate[creationKey] = { ...entry, emailId: realId };
        }
      }
      if (plan.state === "denied") {
        denied[creationKey] = setError(plan.deny ?? "forbiddenFrom", plan.deny === "invalidProperties" ? ["emailId"] : undefined);
        await env.settle(plan);
      }
    }
    if (Object.keys(forwardCreate).length === 0) {
      results.set(callId, [[method, { accountId: box.stalwartAccountId, oldState: null, newState: "none", created: null, notCreated: denied }, callId]]);
      return;
    }
    const forwarded: Record<string, unknown> = { ...args, create: forwardCreate };
    // Patches that name a submission which is not going out would only produce errors.
    if (isRecord(args["onSuccessUpdateEmail"])) {
      forwarded["onSuccessUpdateEmail"] = Object.fromEntries(Object.entries(args["onSuccessUpdateEmail"]).filter(([k]) => !(k.startsWith("#") && k.slice(1) in denied)));
    }
    await forward([[method, forwarded, callId]]);
    if (Object.keys(denied).length === 0) return;
    const rs = results.get(callId) ?? [];
    const mine = rs.find((r) => r[0] === method);
    if (mine) mine[1] = { ...mine[1], notCreated: { ...(isRecord(mine[1]["notCreated"]) ? mine[1]["notCreated"] : {}), ...denied } };
  };

  let segment: MethodCall[] = [];
  for (const call of calls) {
    if (call[0] === "EmailSubmission/set" && isRecord(call[1]["create"])) {
      await forward(segment);
      segment = [];
      const prepared = prepareCall([call[0], { ...call[1], create: {} }, call[2]], results, creation);
      if ("error" in prepared) results.set(call[2], [prepared.error]);
      else await submission(call[0], prepared.call[1], call[1]["create"] as Record<string, unknown>, call[2]);
    } else {
      segment.push(call);
    }
  }
  await forward(segment);
  return { responses: results, uncertain };
}

// ---------------------------------------------------------------------------------------------------------------

export async function executeJmap(ctx: MailContext, userId: string, raw: unknown): Promise<JmapResult> {
  const boxes = await loadGatewayMailboxes(ctx.db, userId);
  const byStalwart = new Map(boxes.map((b) => [b.stalwartAccountId, b]));

  const validated = validateJmapRequest(raw, {
    accountMap: Object.fromEntries(boxes.map((b) => [b.id, b.stalwartAccountId])),
    allowedFromByMailbox: Object.fromEntries(boxes.map((b) => [b.id, b.fromAddresses])),
  });
  if (!validated.ok) return { ok: false, problem: rejectionToProblem(validated.rejection) };
  const request: JmapRequest = validated.request;

  const transport = createTransport({ baseUrl: ctx.stalwartUrl, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), timeoutMs: 30_000 });
  const dailyMax = ctx.dailySendRecipients ?? DEFAULT_DAILY_SEND_RECIPIENTS;
  const dailyUserMax = ctx.dailySendRecipientsPerUser ?? DEFAULT_DAILY_USER_RECIPIENTS;

  const plans = new Map<string, EntryPlan>();
  const settle = async (plan: EntryPlan): Promise<void> => {
    if (plan.settled) return;
    plan.settled = true;
    if (plan.claim) await releaseSend(ctx.db, plan.claim);
    if (plan.budgetTaken) await returnSendBudget(ctx.db, ctx.sessionSecret, plan.box.id, plan.recipients);
    if (plan.userBudgetTaken) await returnUserSendBudget(ctx.db, ctx.sessionSecret, userId, plan.recipients);
    if (plan.publicBudgetTaken) await returnPublicSendBudget(ctx.db, ctx.sessionSecret, plan.recipients);
  };
  const settleAll = async (): Promise<void> => {
    for (const p of plans.values()) await settle(p);
  };

  // 1. Submission guards, before anything is forwarded: idempotency claim (duplicates are refused with nothing created) and
  //    the per-mailbox daily send budget. A real email id is verified here already; a creation reference after its segment ran.
  try {
    const refused = await prepareSubmissions(ctx, transport, request, byStalwart, plans, userId, dailyMax, dailyUserMax);
    if (refused) {
      await settleAll();
      return refused;
    }
  } catch (e) {
    await settleAll();
    throw e;
  }

  // 2. Split per account and run each part with that mailbox's own key.
  const groups = new Map<string, MethodCall[]>();
  for (const call of request.methodCalls) {
    const id = call[1]["accountId"] as string;
    groups.set(id, [...(groups.get(id) ?? []), call]);
  }
  const env: RunEnv = { ctx, transport, using: request.using, plans, settle };
  let outcomes: { stalwartId: string; result: GroupResult }[];
  try {
    outcomes = await Promise.all(
      [...groups.entries()].map(async ([stalwartId, calls]) => {
        const box = byStalwart.get(stalwartId);
        if (!box) throw new MailServiceError("not_found", "Mailbox not found");
        return { stalwartId, result: await runGroup(env, box, calls) };
      }),
    );
  } catch (e) {
    await settleAll();
    throw e;
  }

  // 3. Merge in the original call order. One call can have several responses (implicit Email/set); they share its callId.
  const responsesByCall = new Map<string, MethodResponse[]>();
  const uncertain = new Set<string>();
  for (const { stalwartId, result } of outcomes) {
    const box = byStalwart.get(stalwartId) as GatewayMailbox;
    const allowedIdentities = new Set(box.fromAddresses.map((a) => a.trim().toLowerCase()));
    for (const id of result.uncertain) uncertain.add(id);
    for (const [callId, rs] of result.responses) {
      responsesByCall.set(
        callId,
        rs.map((r) => {
          const response = filterIdentities(sanitizeJmapResponse(r), allowedIdentities);
          return [response[0], rewriteAccountId(response[1], stalwartId, box.id) as Record<string, unknown>, response[2]];
        }),
      );
    }
  }
  const methodResponses: MethodResponse[] = [];
  for (const [, , callId] of request.methodCalls) {
    methodResponses.push(...(responsesByCall.get(callId) ?? [serverFail(callId)]));
  }

  // 4. A submission that definitely did not go out frees its claim and budget so the user can retry. A timeout keeps them (outcome unknown).
  for (const plan of plans.values()) {
    if (plan.settled || uncertain.has(plan.callId)) continue;
    const rs = responsesByCall.get(plan.callId) ?? [];
    const failed = rs.some((r) => r[0] === "error" || (r[0] === "EmailSubmission/set" && isRecord(r[1]["notCreated"]) && plan.creationKey in (r[1]["notCreated"] as Record<string, unknown>)));
    if (failed) await settle(plan);
  }

  return { ok: true, body: { methodResponses, sessionState: await sessionStateFor(boxes.map((b) => b.id)) } };
}

/**
 * Builds the plan for every submission entry, claims idempotency keys and takes the send budget. Returns a problem when the
 * request must be refused as a whole (nothing has been forwarded at that point).
 */
async function prepareSubmissions(
  ctx: MailContext,
  transport: Transport,
  request: JmapRequest,
  byStalwart: ReadonlyMap<string, GatewayMailbox>,
  plans: Map<string, EntryPlan>,
  userId: string,
  configuredDailyMax: number,
  configuredDailyUserMax: number,
): Promise<JmapResult | null> {
  // Self-registered accounts are throttled for their first days (recipients per message and per day).
  let dailyMax = configuredDailyMax;
  let dailyUserMax = configuredDailyUserMax;
  let maxRcptPerMessage = Number.POSITIVE_INFINITY;
  const submits = request.methodCalls.some(([m, a]) => m === "EmailSubmission/set" && isRecord(a["create"]));
  // Role `user` keeps a permanent lower ceiling and counts against one global ceiling. A missing user
  // row or a user without registration time is treated as a new account (throttled), never as unlimited.
  let publicGlobalMax: number | null = null;
  if (submits) {
    const throttle = await getSendThrottle(ctx.db, userId, ctx.newAccount?.days ?? 7, ctx.now());
    if (throttle.publicUser) {
      const ceiling = ctx.userDailyRecipients ?? DEFAULT_USER_DAILY_RCPT;
      dailyMax = Math.min(dailyMax, ceiling);
      dailyUserMax = Math.min(dailyUserMax, ceiling);
      publicGlobalMax = ctx.publicDailyRecipientsGlobal ?? DEFAULT_PUBLIC_DAILY_RCPT_GLOBAL;
      if (throttle.newAccount) {
        const limits = ctx.newAccount ?? { days: 7, maxRecipientsPerMessage: 10, dailyRecipients: 30 };
        maxRcptPerMessage = limits.maxRecipientsPerMessage;
        dailyMax = Math.min(dailyMax, limits.dailyRecipients);
        dailyUserMax = Math.min(dailyUserMax, limits.dailyRecipients);
      }
    }
  }
  const keys = new Map<string, Promise<string>>();
  const keyFor = (box: GatewayMailbox): Promise<string> => {
    let k = keys.get(box.id);
    if (!k) keys.set(box.id, (k = unwrapMailboxKey(ctx, box.id)));
    return k;
  };

  for (const [index, [method, args, callId]] of request.methodCalls.entries()) {
    if (method !== "EmailSubmission/set" || !isRecord(args["create"])) continue;
    const box = byStalwart.get(args["accountId"] as string);
    if (!box) continue; // cannot happen after validation
    for (const [creationKey, entry] of Object.entries(args["create"])) {
      const emailId = isRecord(entry) && typeof entry["emailId"] === "string" ? entry["emailId"] : "";
      const rcpt = isRecord(entry) && isRecord(entry["envelope"]) && Array.isArray(entry["envelope"]["rcptTo"]) ? entry["envelope"]["rcptTo"].length : 0;
      if (rcpt > maxRcptPerMessage) {
        return problem("new_account_recipient_limit", 400, "New accounts may send to at most " + maxRcptPerMessage + " recipients per message", index, { type: "urn:pm:jmap:error:newAccountLimit" });
      }
      const plan: EntryPlan = { callId, creationKey, box, recipients: rcpt, emailId, state: "denied", keyword: null, budgetTaken: false, settled: false };
      plans.set(planKey(callId, creationKey), plan);

      if (emailId.startsWith("#")) {
        // Created earlier in this request: the idempotency keyword is read from what the browser asked to create; the stored
        // message is verified (and must carry the same keyword) once that call has run.
        const ref = emailId.slice(1);
        for (const [m, a] of request.methodCalls.slice(0, index)) {
          if (a["accountId"] !== box.stalwartAccountId) continue;
          const source = m === "Email/set" ? a["create"] : undefined;
          const made = isRecord(source) ? source[ref] : undefined;
          if (isRecord(made)) {
            plan.keyword = findIdempotencyKeyword(made["keywords"]);
            plan.state = "verify";
          }
        }
        if (plan.state === "denied") plan.deny = "invalidProperties";
      } else {
        const stored = await readStored(ctx, transport, await keyFor(box), box, emailId);
        const denial = storedDenial(stored);
        if (stored.kind === "ok" && !denial) {
          plan.state = "ok";
          plan.keyword = stored.keyword;
        } else plan.deny = denial ?? "serverFail";
      }
      if (plan.state === "denied") {
        plan.settled = true; // nothing claimed, nothing to give back
        continue;
      }
      if (!plan.keyword) return problem("idempotency_key_required", 400, "A submission needs an email tagged with a $pm-idem-<uuid> keyword", index);
      const claim = await claimSend(ctx.db, ctx.sessionSecret, box.id, plan.keyword, ctx.now());
      if (!claim) {
        return {
          ok: false,
          problem: { type: "urn:pm:jmap:error:duplicateSubmission", status: 409, code: "duplicate_submission", detail: "This message was already submitted", callIndex: index },
        };
      }
      plan.claim = claim;
    }
  }

  // Daily recipient budgets (atomic, shared by all isolates): first the per-user cap over all mailboxes, then each mailbox.
  const wanted = new Map<string, EntryPlan[]>();
  for (const plan of plans.values()) {
    if (plan.settled) continue;
    wanted.set(plan.box.id, [...(wanted.get(plan.box.id) ?? []), plan]);
  }
  const live = [...wanted.values()].flat();
  if (live.length > 0) {
    const decision = await takeUserSendBudget(ctx.db, ctx.sessionSecret, userId, live.reduce((n, p) => n + p.recipients, 0), dailyUserMax, ctx.now());
    if (!decision.allowed) {
      return problem("send_budget_exceeded", 429, "The daily sending limit has been reached", undefined, {
        type: "urn:pm:jmap:error:sendBudgetExceeded",
        retryAfterSeconds: decision.retryAfterSeconds,
      });
    }
    for (const p of live) p.userBudgetTaken = true;
    if (publicGlobalMax !== null) {
      const global = await takePublicSendBudget(ctx.db, ctx.sessionSecret, live.reduce((n, p) => n + p.recipients, 0), publicGlobalMax, ctx.now());
      if (!global.allowed) {
        return problem("send_budget_exceeded", 429, "The daily sending limit has been reached", undefined, {
          type: "urn:pm:jmap:error:sendBudgetExceeded",
          retryAfterSeconds: global.retryAfterSeconds,
        });
      }
      for (const p of live) p.publicBudgetTaken = true;
    }
  }
  for (const [mailboxId, list] of wanted) {
    const recipients = list.reduce((n, p) => n + p.recipients, 0);
    const decision = await takeSendBudget(ctx.db, ctx.sessionSecret, mailboxId, recipients, dailyMax, ctx.now());
    if (!decision.allowed) {
      return problem("send_budget_exceeded", 429, "The daily sending limit for this mailbox has been reached", undefined, {
        type: "urn:pm:jmap:error:sendBudgetExceeded",
        retryAfterSeconds: decision.retryAfterSeconds,
      });
    }
    for (const p of list) p.budgetTaken = true;
  }
  return null;
}
