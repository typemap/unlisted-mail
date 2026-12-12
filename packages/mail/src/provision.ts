// Mailbox provisioning flow: random password once, mint the mailbox's own JMAP-only API key, discard the password.
import { StalwartAdminClient, assertLocalPart } from "./admin.js";
import { StalwartError } from "./errors.js";
import { callOne, STALWART_MGMT, JMAP_CORE, isRecord } from "./http.js";
import { MAILBOX_KEY_PERMISSIONS } from "./permissions.js";

export interface ProvisionMailboxInput {
  localPart: string;
  /** Domain name (for example `alpha.test`); must already exist in Stalwart. */
  domain: string;
  quotaBytes: number;
  aliases?: readonly string[];
  /** Optional API key expiry (ISO 8601, UTC, no fraction). Default: no expiry; rotation goes through the admin CLI. */
  keyExpiresAt?: string;
}

export type ProvisionMailboxResult =
  | { status: "created"; stalwartAccountId: string; apiKey: string }
  /**
   * The account already exists. Its password and API key are not recoverable here (the Worker cannot read credentials
   * and may not change them: the key is create-only), so no key is returned. The caller keeps its stored key or escalates to the CLI.
   */
  | { status: "exists"; stalwartAccountId: string };

/** 256 random bits, base64url. Exists only inside provisionMailbox. */
export function randomPassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const basicAuth = (user: string, password: string): string => `Basic ${btoa(`${user}:${password}`)}`;

export async function provisionMailbox(admin: StalwartAdminClient, input: ProvisionMailboxInput): Promise<ProvisionMailboxResult> {
  assertLocalPart(input.localPart);
  const domainName = input.domain.toLowerCase();
  const domain = await admin.findDomainByName(domainName);
  if (!domain) throw new StalwartError("domain_not_found", "Domain does not exist in Stalwart");

  const existing = await admin.findAccountByName(input.localPart, domain.id);
  if (existing) return { status: "exists", stalwartAccountId: existing.id };

  // Lives only in this function scope: never returned, stored or logged.
  const password = randomPassword();
  let accountId: string;
  try {
    accountId = (
      await admin.createMailboxAccount({
        localPart: input.localPart,
        domainId: domain.id,
        password,
        quotaBytes: input.quotaBytes,
        ...(input.aliases ? { aliases: input.aliases } : {}),
      })
    ).id;
  } catch (e) {
    if (e instanceof StalwartError && e.code === "account_exists") {
      // Lost a race with a concurrent provisioner: converge on the existing account.
      const raced = await admin.findAccountByName(input.localPart, domain.id);
      if (raced) return { status: "exists", stalwartAccountId: raced.id };
    }
    throw e;
  }

  try {
    const apiKey = await mintOwnApiKey(admin, `${input.localPart}@${domainName}`, password, accountId, input.keyExpiresAt);
    return { status: "created", stalwartAccountId: accountId, apiKey };
  } catch (e) {
    // The account exists with a password nobody knows. Surface the id so the caller can mark it `failed`
    // and repair through the admin CLI; never include the cause chain's request data.
    const code = e instanceof StalwartError ? e.code : "mint_failed";
    const jmapType = e instanceof StalwartError ? e.jmapType : undefined;
    throw new StalwartError("mint_failed", `Account created but API key minting failed (${code})`, {
      accountId,
      ...(jmapType ? { jmapType } : {}),
    });
  }
}

/** Also used by the local admin CLI (`admin:repair-mailbox`) so repaired keys are identical to provisioned ones. */
export async function mintOwnApiKey(
  admin: Pick<StalwartAdminClient, "transport">,
  address: string,
  password: string,
  accountId: string,
  expiresAt: string | undefined,
): Promise<string> {
  const res = await callOne(
    admin.transport,
    basicAuth(address, password),
    "x:ApiKey/set",
    {
      accountId,
      create: {
        k: {
          description: "Worker mailbox JMAP key (JMAP over HTTP only)",
          ...(expiresAt ? { expiresAt } : {}),
          permissions: {
            "@type": "Replace",
            permissions: Object.fromEntries(MAILBOX_KEY_PERMISSIONS.map((p) => [p, true])),
          },
        },
      },
    },
    [JMAP_CORE, STALWART_MGMT],
  );
  const failed = isRecord(res["notCreated"]) ? res["notCreated"]["k"] : undefined;
  if (isRecord(failed)) {
    const type = typeof failed["type"] === "string" ? failed["type"] : "unknown";
    throw new StalwartError(type === "forbidden" ? "forbidden" : "method_error", `ApiKey creation rejected: ${type}`, { jmapType: type });
  }
  const created = isRecord(res["created"]) ? res["created"]["k"] : undefined;
  const secret = isRecord(created) ? created["secret"] : undefined;
  if (typeof secret !== "string" || secret.length < 16) throw new StalwartError("invalid_response", "ApiKey creation returned no secret");
  return secret;
}
