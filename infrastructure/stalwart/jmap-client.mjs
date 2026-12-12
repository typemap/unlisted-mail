// Minimal Stalwart management/JMAP client for local infrastructure scripts (Node >= 22, no dependencies).
// It talks HTTPS to the dev server and trusts exactly one pinned certificate (the dev self-signed cert).
// Secrets are only ever placed in request headers; nothing here logs them.
import https from "node:https";

export const JMAP_CORE = "urn:ietf:params:jmap:core";
export const JMAP_MAIL = "urn:ietf:params:jmap:mail";
export const JMAP_SUBMISSION = "urn:ietf:params:jmap:submission";
export const STALWART_MGMT = "urn:stalwart:jmap";

export class StalwartError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "StalwartError";
    this.status = details.status;
    this.type = details.type;
    this.detail = details.detail;
  }
}

/**
 * @param {{ baseUrl?: string, ca?: string | Buffer, authorization: string, timeoutMs?: number,
 *   transport?: (method: string, path: string, init: { headers?: Record<string, string>, body?: string }) => Promise<{ status: number, headers: Record<string, string | string[] | undefined>, body: Buffer }> }} opts
 *   `transport` replaces the HTTPS transport (used to reach the container-internal listener during bootstrap).
 */
export function createClient({ baseUrl, ca, authorization, timeoutMs = 20_000, transport }) {
  const base = new URL(baseUrl ?? "https://127.0.0.1");
  const agent = new https.Agent({ ca, keepAlive: false });

  /** @returns {Promise<{ status: number, headers: Record<string, string | string[] | undefined>, body: Buffer }>} */
  function request(method, path, { headers = {}, body } = {}) {
    if (transport) {
      return transport(method, path, { headers: { ...(authorization ? { authorization } : {}), ...headers }, body });
    }
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          agent,
          method,
          host: base.hostname,
          port: base.port || 443,
          path,
          headers: { ...(authorization ? { authorization } : {}), ...headers },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
          );
        },
      );
      req.on("timeout", () => req.destroy(new Error("request timeout")));
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  async function session() {
    const res = await request("GET", "/jmap/session");
    if (res.status !== 200) throw new StalwartError(`session request failed`, { status: res.status });
    return JSON.parse(res.body.toString("utf8"));
  }

  /**
   * Raw JMAP request. Returns the parsed response; HTTP-level problems throw.
   * @param {unknown[]} methodCalls
   * @param {string[]} using
   */
  async function jmap(methodCalls, using = [JMAP_CORE, STALWART_MGMT]) {
    const res = await request("POST", "/jmap/", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ using, methodCalls }),
    });
    const text = res.body.toString("utf8");
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StalwartError("non-JSON response", { status: res.status });
    }
    if (res.status !== 200) {
      throw new StalwartError("JMAP request rejected", { status: res.status, type: parsed.type, detail: parsed.detail });
    }
    return parsed;
  }

  /**
   * One method call; throws a StalwartError if the method returns a JMAP error.
   * @returns {Promise<any>} the method response arguments
   */
  async function call(method, args, using) {
    const out = await jmap([[method, args, "c0"]], using);
    const [name, payload] = out.methodResponses[0];
    if (name === "error") {
      throw new StalwartError(`${method} failed: ${payload.type}`, { type: payload.type, detail: payload.description });
    }
    return payload;
  }

  return { request, session, jmap, call };
}

export function basicAuth(user, password) {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

/** Throws unless every item of a /set response succeeded. Error text never includes request values. */
export function assertSet(method, res, { allowNotFoundOnDestroy = false } = {}) {
  const failures = { ...(res.notCreated ?? {}), ...(res.notUpdated ?? {}), ...(res.notDestroyed ?? {}) };
  const keys = Object.keys(failures);
  if (keys.length > 0 && !(allowNotFoundOnDestroy && keys.every((k) => failures[k]?.type === "notFound"))) {
    const first = failures[keys[0]];
    throw new StalwartError(
      `${method} rejected for ${keys.join(",")}: ${first?.type ?? "unknown"}${first?.description ? ` (${first.description})` : ""}`,
      { type: first?.type, detail: first?.description },
    );
  }
  return res;
}
