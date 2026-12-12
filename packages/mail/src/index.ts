export { StalwartError, type StalwartErrorCode, type StalwartErrorDetails } from "./errors.js";
export {
  StalwartAdminClient,
  isValidDomainName,
  isValidLocalPart,
  type StalwartDomainInfo,
  type StalwartAccountInfo,
  type StalwartApiKeyInfo,
  type ApiKeyAudit,
  type StalwartAdminOptions,
  type StalwartDomain,
  type StalwartAccount,
  type CreateMailboxAccountInput,
  type AccountUsage,
} from "./admin.js";
export { provisionMailbox, type ProvisionMailboxInput, type ProvisionMailboxResult } from "./provision.js";
export type { FetchLike } from "./http.js";
export {
  validateJmapRequest,
  GATEWAY_LIMITS,
  JMAP_CAPABILITIES,
  type GatewayOptions,
  type GatewayRejection,
  type GatewayResult,
  type JmapRequest,
  type MethodCall,
  type RejectionCode,
} from "./gateway.js";

export { buildDomainDnsRecords, verificationModeFor, verifyRecordsViaDoh, DOH_ENDPOINT, type DnsRecord, type DnsPurpose, type RecordCheck, type VerifyResult, type DomainDnsRecords, type VerificationMode } from "./dns.js";
export { createTransport, isRecord, type MethodResponse, type Transport } from "./http.js";
export * from "./service/context.js";
export * from "./service/domains.js";
export * from "./service/mailboxes.js";
export * from "./service/aliases.js";
export * from "./service/jmap.js";
export * from "./service/blobs.js";
export * from "./service/events.js";
export * from "./service/reconcile.js";
export * from "./service/registration.js";
export * from "./service/session-check.js";
export { IDEM_SCOPE, IDEM_TTL_MS, findIdempotencyKeyword } from "./service/send-guard.js";

export const PACKAGE_NAME = "@pm/mail" as const;
