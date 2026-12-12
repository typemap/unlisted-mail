import { schema, type Db } from "@pm/database";

export type SecurityEventType =
  | "login_success"
  | "login_failure"
  | "logout"
  | "session_revoked"
  | "device_revoked"
  | "totp_enrolled"
  | "recovery_code_used"
  | "recovery_codes_regenerated"
  | "admin_created"
  | "admin_password_reset"
  | "account_registered"
  | "account_recovered"
  | "recovery_failed"
  | "registration_repair_needed";

/** AU-14: type, user, time and a few scalar details. Never an IP, user agent, login attempt, secret or code. */
export async function recordSecurityEvent(
  db: Db,
  type: SecurityEventType,
  userId: string | null,
  details: Record<string, string | number | boolean | null> = {},
): Promise<void> {
  await db.insert(schema.securityEvents).values({ type, userId, details });
}
