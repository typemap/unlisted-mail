/** Machine-readable failure classes. Messages never contain secrets, credentials or request bodies. */
export type StalwartErrorCode =
  | "unreachable"
  | "timeout"
  | "unauthorized"
  | "forbidden"
  | "http_error"
  | "invalid_response"
  | "method_error"
  | "invalid_input"
  | "domain_not_found"
  | "account_exists"
  | "role_unavailable"
  | "mint_failed";

export interface StalwartErrorDetails {
  /** HTTP status when the failure came from an HTTP response. */
  status?: number;
  /** JMAP error type (for example `forbidden`) when the failure came from a method response. */
  jmapType?: string;
  /** Stalwart account id when the failure happened after an account was created (never a secret). */
  accountId?: string;
}

export class StalwartError extends Error {
  readonly code: StalwartErrorCode;
  readonly status: number | undefined;
  readonly jmapType: string | undefined;
  readonly accountId: string | undefined;

  constructor(code: StalwartErrorCode, message: string, details: StalwartErrorDetails = {}, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StalwartError";
    this.code = code;
    this.status = details.status;
    this.jmapType = details.jmapType;
    this.accountId = details.accountId;
  }
}
