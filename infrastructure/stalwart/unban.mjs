// Remove auto-bans (Stalwart BlockedIp objects) for the docker gateway / loopback on the LOCAL dev stack.
// Talks to the container-internal listener (127.0.0.1:8080 inside the container, not published), which is
// reachable even when the gateway IP is banned on the published ports. Credentials are read in-process
// from infrastructure/.secrets/dev-admin.env and are never printed. Dev only.
import { ADMIN_USER, compose, execClient, networkGateway, readKey, waitFor } from "./common.mjs";

const MGMT_ACCOUNT_CAP = "urn:stalwart:jmap";

/** Is `ip` (v4 string) equal to, or inside the CIDR/plain address of, `entry` (e.g. "172.18.0.1", "172.18.0.0/16")? */
function entryCovers(entry, ip) {
  const [addr, bitsRaw] = String(entry).split("/");
  const toInt = (s) => {
    const p = s.split(".").map(Number);
    return p.length === 4 && p.every((n) => n >= 0 && n <= 255) ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0 : null;
  };
  const a = toInt(addr);
  const b = toInt(ip);
  if (a === null || b === null) return false;
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

export async function unban() {
  const password = readKey("STALWART_ADMIN_PASSWORD") ?? process.env.STALWART_ADMIN_PASSWORD;
  if (!password) throw new Error("STALWART_ADMIN_PASSWORD missing (infrastructure/.secrets/dev-admin.env)");
  const gateway = networkGateway();
  const admin = execClient(ADMIN_USER, password);
  const accountId = (await admin.session()).primaryAccounts[MGMT_ACCOUNT_CAP];
  const res = await admin.call("x:BlockedIp/get", { accountId, ids: null });
  const targets = (res.list ?? []).filter((b) => {
    const addr = b.address ?? b.ip ?? b.id;
    return ["127.0.0.1", gateway].some((ip) => entryCovers(addr, ip));
  });
  if (targets.length === 0) {
    console.log(`[unban] no bans for ${gateway} or 127.0.0.1 (${(res.list ?? []).length} other entr${(res.list ?? []).length === 1 ? "y" : "ies"})`);
    return 0;
  }
  const out = await admin.call("x:BlockedIp/set", { accountId, destroy: targets.map((t) => t.id) });
  const failed = Object.keys(out.notDestroyed ?? {});
  if (failed.length > 0) throw new Error(`could not remove ${failed.length} ban(s): ${out.notDestroyed[failed[0]]?.type}`);
  // Stalwart caches blocked IPs in memory: restart so the removal takes effect on the published ports.
  compose(["restart", "stalwart"]);
  await waitFor("stalwart ready", async () => (await admin.request("GET", "/healthz/live")).status === 200, { timeoutMs: 90_000 });
  console.log(`[unban] removed ${targets.length} ban(s) covering ${gateway}; stalwart restarted`);
  return targets.length;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`) {
  unban().catch((e) => {
    console.error(`[unban] ${e.message}`);
    process.exit(1);
  });
}
