// LOCAL ADMIN ONLY. A Stalwart management client that uses the ADMIN credential. It exists in `scripts/`
// on purpose: it must never be imported from packages/*/src or apps/*/src, so the Worker cannot gain these abilities
// (account update, credential reset, key destruction, catch-all). Secrets only ever go into request headers; error
// messages carry JMAP error types, never request values.
import https from "node:https";
import { StalwartError } from "../../packages/mail/src/errors.js";
import { JMAP_CORE, STALWART_MGMT, callOne, createTransport, isRecord, type FetchLike, type Transport } from "../../packages/mail/src/http.js";

export interface AdminStalwartOptions {
  baseUrl: string;
  /** Login of the Stalwart admin (for example `admin@alpha.test`). */
  user: string;
  password: string;
  fetch?: FetchLike | undefined;
}

export interface RemoteDomain {
  id: string;
  name: string;
  catchAllAddress: string | null;
}

export interface RemoteAccount {
  id: string;
  name: string;
  domainId: string;
}

export interface RemoteApiKey {
  id: string;
  description: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  allowedIps: string[];
}

type Json = Record<string, unknown>;

/** fetch over node:https. `ca` pins a certificate; `servername` overrides the TLS name (SSH tunnel to a real host). */
export function nodeHttpsFetch(opts: { ca?: Buffer | undefined; servername?: string | undefined } = {}): FetchLike {
  return (input, init) =>
    new Promise((resolve, reject) => {
      const url = new URL(input);
      const req = https.request(
        {
          ...(opts.ca ? { ca: opts.ca } : {}),
          ...(opts.servername ? { servername: opts.servername } : {}),
          host: url.hostname,
          port: url.port || 443,
          path: url.pathname + url.search,
          method: init?.method ?? "GET",
          headers: Object.fromEntries(new Headers(init?.headers as ConstructorParameters<typeof Headers>[0])),
          timeout: 30_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const status = res.statusCode ?? 0;
            const empty = status === 204 || status === 304;
            resolve(new Response(empty ? null : Buffer.concat(chunks), { status }));
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      if (typeof init?.body === "string") req.write(init.body);
      req.end();
    });
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export class AdminStalwart {
  readonly transport: Transport;
  readonly #auth: string;
  #accountId: string | undefined;

  constructor(opts: AdminStalwartOptions) {
    if (!opts.password) throw new StalwartError("invalid_input", "Missing Stalwart admin password");
    this.transport = createTransport({ baseUrl: opts.baseUrl, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
    this.#auth = `Basic ${Buffer.from(`${opts.user}:${opts.password}`, "utf8").toString("base64")}`;
  }

  async #own(): Promise<string> {
    if (this.#accountId) return this.#accountId;
    const session = await this.transport.session(this.#auth);
    const id = session.primaryAccounts[STALWART_MGMT];
    if (!id) throw new StalwartError("invalid_response", "Admin session has no management account");
    this.#accountId = id;
    return id;
  }

  async call(method: string, args: Json): Promise<Json> {
    return callOne(this.transport, this.#auth, method, { accountId: await this.#own(), ...args }, [JMAP_CORE, STALWART_MGMT]);
  }

  /** `accountId` is the account the object belongs to (API keys are per account), not the admin's own. */
  callFor(method: string, accountId: string, args: Json): Promise<Json> {
    return this.#callFor(method, accountId, args);
  }

  async #callFor(method: string, accountId: string, args: Json): Promise<Json> {
    return callOne(this.transport, this.#auth, method, { accountId, ...args }, [JMAP_CORE, STALWART_MGMT]);
  }

  async #list(method: string, args: Json = {}): Promise<Json[]> {
    const res = await this.call(method, { ids: null, ...args });
    if (!Array.isArray(res["list"])) throw new StalwartError("invalid_response", `${method} returned no list`);
    return res["list"].filter(isRecord);
  }

  async listDomains(): Promise<RemoteDomain[]> {
    return (await this.#list("x:Domain/get")).flatMap((d) =>
      typeof d["id"] === "string" && typeof d["name"] === "string" ? [{ id: d["id"], name: d["name"], catchAllAddress: str(d["catchAllAddress"]) }] : [],
    );
  }

  async listAccounts(): Promise<RemoteAccount[]> {
    return (await this.#list("x:Account/get")).flatMap((a) =>
      typeof a["id"] === "string" && typeof a["name"] === "string" && typeof a["domainId"] === "string" ? [{ id: a["id"], name: a["name"], domainId: a["domainId"] }] : [],
    );
  }

  /** Raw account object (credentials are masked by Stalwart). Null when it does not exist. */
  async getAccount(id: string): Promise<Json | null> {
    const res = await this.call("x:Account/get", { ids: [id] });
    const first = Array.isArray(res["list"]) ? res["list"][0] : undefined;
    return isRecord(first) ? first : null;
  }

  async #update(method: string, id: string, patch: Json, accountId?: string): Promise<void> {
    const res = accountId ? await this.#callFor(method, accountId, { update: { [id]: patch } }) : await this.call(method, { update: { [id]: patch } });
    const failed = isRecord(res["notUpdated"]) ? res["notUpdated"][id] : undefined;
    if (isRecord(failed)) {
      const type = str(failed["type"]) ?? "unknown";
      throw new StalwartError("method_error", `${method} rejected: ${type}`, { jmapType: type });
    }
  }

  /** `address` is the catch-all target (a full mailbox address) or null to turn the catch-all off. */
  async setDomainCatchAll(domainId: string, address: string | null): Promise<void> {
    await this.#update("x:Domain/set", domainId, { catchAllAddress: address });
  }

  /**
   * Adds an alias to an account unless it is already there. Returns "present" when nothing needed to change.
   * Rewrites the whole `aliases` map (existing entries are passed back unchanged) so no patch-path semantics matter.
   */
  async addAlias(accountId: string, alias: { name: string; domainId: string; enabled: boolean }): Promise<"added" | "present" | "enabled_changed"> {
    const account = await this.getAccount(accountId);
    if (!account) throw new StalwartError("method_error", "Account not found", { jmapType: "notFound" });
    const current: Json = isRecord(account["aliases"]) ? account["aliases"] : {};
    const found = Object.entries(current).find(([, v]) => isRecord(v) && v["name"] === alias.name && v["domainId"] === alias.domainId);
    if (found) {
      const [key, value] = found;
      if (isRecord(value) && (value["enable"] !== false) === alias.enabled) return "present";
      await this.#update("x:Account/set", accountId, { aliases: { ...current, [key]: { ...(value as Json), enable: alias.enabled } } });
      return "enabled_changed";
    }
    let n = Object.keys(current).length;
    while (String(n) in current) n++;
    await this.#update("x:Account/set", accountId, { aliases: { ...current, [String(n)]: { name: alias.name, domainId: alias.domainId, enable: alias.enabled } } });
    return "added";
  }

  async listApiKeys(accountId: string): Promise<RemoteApiKey[]> {
    const res = await this.#callFor("x:ApiKey/get", accountId, { ids: null });
    const list = Array.isArray(res["list"]) ? res["list"].filter(isRecord) : [];
    return list.flatMap((k) =>
      typeof k["id"] === "string"
        ? [
            {
              id: k["id"],
              description: str(k["description"]),
              createdAt: str(k["createdAt"]),
              expiresAt: str(k["expiresAt"]),
              allowedIps: isRecord(k["allowedIps"]) ? Object.keys(k["allowedIps"]) : [],
            },
          ]
        : [],
    );
  }

  async destroyApiKeys(accountId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const res = await this.#callFor("x:ApiKey/set", accountId, { destroy: [...ids] });
    const failed = isRecord(res["notDestroyed"]) ? Object.values(res["notDestroyed"])[0] : undefined;
    if (isRecord(failed)) {
      const type = str(failed["type"]) ?? "unknown";
      throw new StalwartError("method_error", `ApiKey destroy rejected: ${type}`, { jmapType: type });
    }
  }

  /**
   * Replaces the account's password. Only the Password credential entry is replaced. The new secret is sent once and
   * never returned or logged.
   */
  async setAccountPassword(accountId: string, password: string): Promise<void> {
    const account = await this.getAccount(accountId);
    if (!account) throw new StalwartError("method_error", "Account not found", { jmapType: "notFound" });
    const current: Json = isRecord(account["credentials"]) ? account["credentials"] : {};
    const entry = Object.entries(current).find(([, v]) => isRecord(v) && v["@type"] === "Password");
    const key = entry?.[0] ?? String(Object.keys(current).length);
    // JMAP patch path: only this entry changes (masked values of other entries are never written back).
    await this.#update("x:Account/set", accountId, { [`credentials/${key}`]: { "@type": "Password", secret: password } });
  }
}
