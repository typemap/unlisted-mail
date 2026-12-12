// Create/read-only Stalwart management client for the Worker. There are deliberately no update or
// delete methods on this class: disable, credential reset and delete run only from the local admin CLI.
import { StalwartError } from "./errors.js";
import { assertSetOk, callOne, createTransport, isRecord, STALWART_MGMT, JMAP_CORE, type FetchLike, type Transport } from "./http.js";

export interface StalwartAdminOptions {
  baseUrl: string;
  /** Provisioning API key (`API_...`). Sent only as a Bearer header. */
  apiKey: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /**
   * Id of the custom mailbox role. If omitted it is discovered from existing mailbox accounts (the single custom role
   * shared by all accounts other than the provisioner). The provisioning key cannot read roles (by design).
   */
  mailboxRoleId?: string;
}

export interface StalwartDomain {
  id: string;
  name: string;
}

export interface StalwartDomainInfo extends StalwartDomain {
  /** Catch-all target address configured on the domain, if any. */
  catchAllAddress: string | null;
}

export interface StalwartAccount {
  id: string;
  name: string;
  domainId: string;
  address: string | null;
}

export interface StalwartAccountInfo extends StalwartAccount {
  /** Account kind (`User`, `Group`, ...). */
  kind: string;
  /** Alias local parts with the domain they live on. */
  aliases: { name: string; domainId: string; enabled: boolean }[];
}

/** Metadata of an API key. The secret is never returned by Stalwart and never read here. */
export interface StalwartApiKeyInfo {
  id: string;
  description: string | null;
  expiresAt: string | null;
}

export type ApiKeyAudit =
  | { status: "ok"; keys: StalwartApiKeyInfo[] }
  | { status: "unavailable"; reason: "forbidden" | "error" };

export interface CreateMailboxAccountInput {
  localPart: string;
  domainId: string;
  /** Initial password (set once at creation; the caller discards it after minting the mailbox API key). */
  password: string;
  quotaBytes: number;
  /** Alias local parts on the same domain. */
  aliases?: readonly string[];
}

export interface AccountUsage {
  usedBytes: number;
  quotaBytes: number | null;
}

const LOCAL_PART = /^[a-z0-9][a-z0-9._+-]{0,63}$/;
export const DOMAIN_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

export function isValidLocalPart(value: string): boolean {
  return LOCAL_PART.test(value);
}

export function isValidDomainName(value: string): boolean {
  return DOMAIN_NAME.test(value);
}

export function assertLocalPart(value: string): void {
  if (!LOCAL_PART.test(value)) throw new StalwartError("invalid_input", "Invalid mailbox local part");
}

export class StalwartAdminClient {
  readonly #transport: Transport;
  readonly #auth: string;
  #mailboxRoleId: string | undefined;
  #accountId: string | undefined;

  constructor(opts: StalwartAdminOptions) {
    if (!opts.apiKey) throw new StalwartError("invalid_input", "Missing provisioning API key");
    this.#transport = createTransport({
      baseUrl: opts.baseUrl,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    this.#auth = `Bearer ${opts.apiKey}`;
    this.#mailboxRoleId = opts.mailboxRoleId;
  }

  /** Underlying transport (shared with the mint step, which uses a different credential). */
  get transport(): Transport {
    return this.#transport;
  }

  async #ownAccountId(): Promise<string> {
    if (this.#accountId) return this.#accountId;
    const session = await this.#transport.session(this.#auth);
    const id = session.primaryAccounts[STALWART_MGMT];
    if (!id) throw new StalwartError("invalid_response", "Provisioning session has no management account");
    this.#accountId = id;
    return id;
  }

  async #call(method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const accountId = await this.#ownAccountId();
    return callOne(this.#transport, this.#auth, method, { accountId, ...args }, [JMAP_CORE, STALWART_MGMT]);
  }

  async #list(method: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>[]> {
    const res = await this.#call(method, { ids: null, ...args });
    const list = res["list"];
    if (!Array.isArray(list)) throw new StalwartError("invalid_response", `${method} returned no list`);
    return list.filter(isRecord);
  }

  async findDomainByName(name: string): Promise<StalwartDomain | null> {
    const domain = (await this.#list("x:Domain/get")).find((d) => d["name"] === name.toLowerCase());
    return domain ? toDomain(domain) : null;
  }

  /** DKIM keys are generated automatically by Stalwart; catch-all is explicitly off. Idempotent. */
  async createDomain(name: string): Promise<StalwartDomain> {
    const normalized = name.toLowerCase();
    if (!DOMAIN_NAME.test(normalized)) throw new StalwartError("invalid_input", "Invalid domain name");
    const existing = await this.findDomainByName(normalized);
    if (existing) return existing;
    const res = await this.#call("x:Domain/set", {
      create: { d: { name: normalized, catchAllAddress: null } },
    });
    assertSetOk("x:Domain/set", res);
    const created = isRecord(res["created"]) ? res["created"]["d"] : undefined;
    const id = isRecord(created) ? created["id"] : undefined;
    if (typeof id !== "string") throw new StalwartError("invalid_response", "Domain creation returned no id");
    return { id, name: normalized };
  }

  /** The DNS records Stalwart wants published for a domain (zone file text), or null if it is not generated yet. */
  async getDomainDnsZone(domainId: string): Promise<string | null> {
    const res = await this.#call("x:Domain/get", { ids: [domainId] });
    const first = Array.isArray(res["list"]) ? res["list"][0] : undefined;
    if (!isRecord(first)) throw new StalwartError("method_error", "Domain not found", { jmapType: "notFound" });
    const zone = first["dnsZoneFile"];
    return typeof zone === "string" && zone.length > 0 ? zone : null;
  }

  /** All domains (read-only; used by the reconciler). */
  async listDomains(): Promise<StalwartDomainInfo[]> {
    return (await this.#list("x:Domain/get")).map((d) => ({
      ...toDomain(d),
      catchAllAddress: typeof d["catchAllAddress"] === "string" ? d["catchAllAddress"] : null,
    }));
  }

  /** All accounts with their aliases (read-only; used by the reconciler). Credentials are masked by Stalwart and ignored here. */
  async listAccounts(): Promise<StalwartAccountInfo[]> {
    return (await this.#list("x:Account/get")).map((a) => {
      const aliases = isRecord(a["aliases"]) ? Object.values(a["aliases"]).filter(isRecord) : [];
      return {
        ...toAccount(a),
        kind: typeof a["@type"] === "string" ? a["@type"] : "unknown",
        aliases: aliases.flatMap((al) =>
          typeof al["name"] === "string" && typeof al["domainId"] === "string"
            ? [{ name: al["name"], domainId: al["domainId"], enabled: al["enable"] !== false }]
            : [],
        ),
      };
    });
  }

  /** Usage for several accounts in one call. Accounts that Stalwart does not know are absent from the map. */
  async getAccountsUsage(ids: readonly string[]): Promise<Map<string, AccountUsage>> {
    const out = new Map<string, AccountUsage>();
    if (ids.length === 0) return out;
    const list = await this.#list("x:Account/get", { ids: [...ids] });
    for (const a of list) {
      if (typeof a["id"] !== "string") continue;
      const quotas = isRecord(a["quotas"]) ? a["quotas"] : {};
      const quota = quotas["maxDiskQuota"];
      out.set(a["id"], {
        usedBytes: typeof a["usedDiskQuota"] === "number" ? a["usedDiskQuota"] : 0,
        quotaBytes: typeof quota === "number" ? quota : null,
      });
    }
    return out;
  }

  /**
   * Key audit (report only): metadata of the API keys on the provisioner account. The provisioning key is create-only
   * by design and normally cannot read them; then this returns `unavailable` instead of guessing.
   */
  async auditOwnApiKeys(): Promise<ApiKeyAudit> {
    try {
      const own = await this.#ownAccountId();
      const res = await callOne(this.#transport, this.#auth, "x:ApiKey/get", { accountId: own, ids: null }, [JMAP_CORE, STALWART_MGMT]);
      const list = Array.isArray(res["list"]) ? res["list"].filter(isRecord) : [];
      return {
        status: "ok",
        keys: list.flatMap((k) =>
          typeof k["id"] === "string"
            ? [
                {
                  id: k["id"],
                  description: typeof k["description"] === "string" ? k["description"] : null,
                  expiresAt: typeof k["expiresAt"] === "string" ? k["expiresAt"] : null,
                },
              ]
            : [],
        ),
      };
    } catch (e) {
      return { status: "unavailable", reason: e instanceof StalwartError && e.code === "forbidden" ? "forbidden" : "error" };
    }
  }

  async findAccountByName(localPart: string, domainId: string): Promise<StalwartAccount | null> {
    const found = (await this.#list("x:Account/get")).find((a) => a["name"] === localPart && a["domainId"] === domainId);
    return found ? toAccount(found) : null;
  }

  async getAccountUsage(accountId: string): Promise<AccountUsage> {
    const res = await this.#call("x:Account/get", { ids: [accountId] });
    const first = Array.isArray(res["list"]) ? res["list"][0] : undefined;
    if (!isRecord(first)) throw new StalwartError("method_error", "Account not found", { jmapType: "notFound" });
    const quotas = isRecord(first["quotas"]) ? first["quotas"] : {};
    const quota = quotas["maxDiskQuota"];
    return {
      usedBytes: typeof first["usedDiskQuota"] === "number" ? first["usedDiskQuota"] : 0,
      quotaBytes: typeof quota === "number" ? quota : null,
    };
  }

  /** Creates a mailbox account with the custom mailbox role. Fails with `account_exists` if the name is taken. */
  async createMailboxAccount(input: CreateMailboxAccountInput): Promise<StalwartAccount> {
    assertLocalPart(input.localPart);
    if (input.password.length < 32) throw new StalwartError("invalid_input", "Mailbox password too short");
    if (!Number.isSafeInteger(input.quotaBytes) || input.quotaBytes <= 0) throw new StalwartError("invalid_input", "Invalid quota");
    const aliases = input.aliases ?? [];
    for (const a of aliases) assertLocalPart(a);

    const roleId = await this.#resolveMailboxRoleId();
    const res = await this.#call("x:Account/set", {
      create: {
        a: {
          "@type": "User",
          name: input.localPart,
          domainId: input.domainId,
          roles: { "@type": "Custom", roleIds: { [roleId]: true } },
          credentials: { 0: { "@type": "Password", secret: input.password } },
          aliases: Object.fromEntries(aliases.map((name, i) => [String(i), { name, domainId: input.domainId, enable: true }])),
          quotas: { maxDiskQuota: input.quotaBytes },
        },
      },
    });
    const failed = isRecord(res["notCreated"]) ? res["notCreated"]["a"] : undefined;
    if (isRecord(failed)) {
      const type = typeof failed["type"] === "string" ? failed["type"] : "unknown";
      // Stalwart reports a duplicate name as a property/uniqueness violation.
      const code = type === "forbidden" ? "forbidden" : /already|exist|primaryKey|unique/i.test(type) ? "account_exists" : "method_error";
      throw new StalwartError(code, `Account creation rejected: ${type}`, { jmapType: type });
    }
    assertSetOk("x:Account/set", res);
    const created = isRecord(res["created"]) ? res["created"]["a"] : undefined;
    const id = isRecord(created) ? created["id"] : undefined;
    if (typeof id !== "string") throw new StalwartError("invalid_response", "Account creation returned no id");
    return { id, name: input.localPart, domainId: input.domainId, address: null };
  }

  async #resolveMailboxRoleId(): Promise<string> {
    if (this.#mailboxRoleId) return this.#mailboxRoleId;
    const own = await this.#ownAccountId();
    const roleIds = new Set<string>();
    for (const account of await this.#list("x:Account/get")) {
      if (account["id"] === own) continue;
      const roles = account["roles"];
      if (!isRecord(roles) || roles["@type"] !== "Custom" || !isRecord(roles["roleIds"])) continue;
      for (const id of Object.keys(roles["roleIds"])) roleIds.add(id);
    }
    const [only, ...rest] = [...roleIds];
    if (!only || rest.length > 0) {
      throw new StalwartError("role_unavailable", "Cannot determine the mailbox role id; pass mailboxRoleId explicitly");
    }
    this.#mailboxRoleId = only;
    return only;
  }
}

function toDomain(d: Record<string, unknown>): StalwartDomain {
  if (typeof d["id"] !== "string" || typeof d["name"] !== "string") throw new StalwartError("invalid_response", "Malformed domain");
  return { id: d["id"], name: d["name"] };
}

function toAccount(a: Record<string, unknown>): StalwartAccount {
  if (typeof a["id"] !== "string" || typeof a["name"] !== "string" || typeof a["domainId"] !== "string") {
    throw new StalwartError("invalid_response", "Malformed account");
  }
  return { id: a["id"], name: a["name"], domainId: a["domainId"], address: typeof a["emailAddress"] === "string" ? a["emailAddress"] : null };
}
