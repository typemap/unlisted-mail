// TEST-ONLY, ISOLATED: uses the Stalwart ADMIN credential (STALWART_ADMIN_PASSWORD, from infrastructure/.secrets/dev-admin.env, never the Worker's .dev.vars) only to clean up the accounts and
// domains the provisioning tests created (the provisioning key cannot delete, by design). It changes no roles, keys
// or permissions. Must never be imported from packages/*/src or apps/*/src.
import { basic, jmapRequest, type StalwartEnv } from "./stalwart.js";

const MGMT = "urn:stalwart:jmap";
const CORE = "urn:ietf:params:jmap:core";

type Json = Record<string, unknown>;

async function adminCall(env: StalwartEnv, method: string, args: Json): Promise<Json> {
  const auth = basic("admin@alpha.test", env.adminPassword);
  const session = await jmapRequest(env.ca, auth, "/jmap/session");
  const accountId = (session.json["primaryAccounts"] as Record<string, string>)[MGMT];
  const res = await jmapRequest(env.ca, auth, "/jmap/", {
    using: [CORE, MGMT],
    methodCalls: [[method, { accountId, ...args }, "c"]],
  });
  const first = (res.json["methodResponses"] as [string, Json, string][])[0];
  if (!first || first[0] === "error") throw new Error(`admin ${method} failed: ${String(first?.[1]["type"])}`);
  return first[1];
}

/** Destroys accounts whose name starts with `p105-` and domains whose name starts with `p105-`. Nothing else. */
export function destroyP105Objects(env: StalwartEnv): Promise<void> {
  return destroyPrefixedObjects(env, "p105-");
}

/** Same for the mail gateway tests (`p3-` accounts and domains). Nothing else. */
export function destroyP3Objects(env: StalwartEnv): Promise<void> {
  return destroyPrefixedObjects(env, "p3-");
}

/** Same for the JMAP gateway security probes (`p3s01-`, deliberately not under `p3-` so the two cleanups cannot destroy each other's live objects). */
export function destroyP3S01Objects(env: StalwartEnv): Promise<void> {
  return destroyPrefixedObjects(env, "p3s01-");
}

/** Same for the header-injection probes (`p3re-`, separate prefix so parallel test files cannot destroy each other's live objects). */
export function destroyP3ReObjects(env: StalwartEnv): Promise<void> {
  return destroyPrefixedObjects(env, "p3re-");
}

/** Same for the address/MIME allowlist probes (`p3rr-`, not a prefix of `p3re-`, so the cleanups cannot destroy each other's live objects). */
export function destroyP3Re2Objects(env: StalwartEnv): Promise<void> {
  return destroyPrefixedObjects(env, "p3rr-");
}

/** Same for the admin CLI tests (`p3cli-` accounts and domains). Nothing else. */
export function destroyP3CliObjects(env: StalwartEnv): Promise<void> {
  return destroyPrefixedObjects(env, "p3cli-");
}

async function destroyPrefixedObjects(env: StalwartEnv, prefix: string): Promise<void> {
  const q = await adminCall(env, "x:Account/query", {});
  const accounts = ((await adminCall(env, "x:Account/get", { ids: q["ids"] }))["list"] as Json[]).filter(
    (a) => typeof a["name"] === "string" && a["name"].startsWith(prefix),
  );
  if (accounts.length > 0) await adminCall(env, "x:Account/set", { destroy: accounts.map((a) => a["id"]) });
  const domains = ((await adminCall(env, "x:Domain/get", { ids: null }))["list"] as Json[]).filter(
    (d) => typeof d["name"] === "string" && d["name"].startsWith(prefix),
  );
  if (domains.length === 0) return;
  // A domain with DKIM signatures is "linked" and cannot be destroyed until those are gone.
  const ids = new Set(domains.map((d) => d["id"]));
  const signatures = ((await adminCall(env, "x:DkimSignature/get", { ids: null }))["list"] as Json[]).filter((k) => ids.has(k["domainId"]));
  if (signatures.length > 0) await adminCall(env, "x:DkimSignature/set", { destroy: signatures.map((k) => k["id"]) });
  const res = await adminCall(env, "x:Domain/set", { destroy: [...ids] });
  const failed = Object.keys((res["notDestroyed"] ?? {}) as Json);
  if (failed.length > 0) console.warn(`[cleanup] could not destroy ${failed.length} test domain(s)`);
}
