import type { Context } from "hono";
import type { ZodType, z } from "zod";
import type { AppEnv } from "../env.js";
import { ApiError } from "../errors.js";

/** Strict JSON body parsing (AU-12): content type, valid JSON, and a zod schema that rejects unknown keys. */
export async function parseJson<T extends ZodType>(c: Context<AppEnv>, schema: T): Promise<z.infer<T>> {
  if (!/^application\/json(\s*;|$)/i.test(c.req.header("Content-Type") ?? "")) {
    throw new ApiError(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, "invalid_json", "Request body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "invalid_request", "Request body is invalid");
  return parsed.data;
}

function parseIpv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null; // no leading zeros (ambiguous octal readings)
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

/** Parses an IPv6 text form into 8 groups of 16 bits, or null. Accepts `::` compression and a trailing dotted quad. */
function parseIpv6(text: string): number[] | null {
  let work = text;
  const lastColon = work.lastIndexOf(":");
  const tail = work.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hex = (a: number, b: number): string => ((a << 8) | b).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hex(v4[0] as number, v4[1] as number)}:${hex(v4[2] as number, v4[3] as number)}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] as string);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = toGroups(halves[1] as string);
  if (!rest) return null;
  const missing = 8 - head.length - rest.length;
  if (missing < 1) return null; // `::` must stand for at least one group
  return [...head, ...new Array<number>(missing).fill(0), ...rest];
}

/** RFC 5952 text of 8 groups (the longest run of at least two zero groups becomes `::`). */
function formatIpv6(groups: readonly number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = (g: number): string => g.toString(16);
  if (bestLen < 2) return groups.map(hex).join(":");
  return `${groups.slice(0, bestStart).map(hex).join(":")}::${groups.slice(bestStart + bestLen).map(hex).join(":")}`;
}

/**
 * Limiter key of a client address (one IPv6 /64 must not get unlimited fresh buckets): IPv4 stays as it is, an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) becomes its
 * IPv4, any other IPv6 address becomes its /64 prefix (`2001:db8:1:2::/64`) because one connection owns a whole /64.
 * Null when the text is not an IP address.
 */
export function normalizeClientIp(raw: string): string | null {
  const text = raw.trim().toLowerCase();
  if (text.length === 0 || text.length > 64 || !/^[0-9a-f:.]+$/.test(text)) return null;
  if (!text.includes(":")) {
    const v4 = parseIpv4(text);
    return v4 ? v4.join(".") : null;
  }
  const g = parseIpv6(text);
  if (!g) return null;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const a = g[6] as number;
    const b = g[7] as number;
    return [a >> 8, a & 255, b >> 8, b & 255].join(".");
  }
  return `${formatIpv6([g[0] as number, g[1] as number, g[2] as number, g[3] as number, 0, 0, 0, 0])}/64`;
}

/** Client IP as set by Cloudflare, normalised for rate limiting (normalizeClientIp). Only ever HMAC'd, never stored or logged. */
export function clientIp(c: Context<AppEnv>): string | null {
  const ip = c.req.header("CF-Connecting-IP");
  return ip ? normalizeClientIp(ip) : null;
}

/** Coarse browser family only (never the full user-agent string). */
export function userAgentFamily(c: Context<AppEnv>): string | null {
  const ua = c.req.header("User-Agent") ?? "";
  if (/Edg(e|A|iOS)?\//.test(ua)) return "Edge";
  if (/OPR\/|Opera/.test(ua)) return "Opera";
  if (/Firefox\/|FxiOS\//.test(ua)) return "Firefox";
  if (/Chrome\/|Chromium\/|CriOS\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return null;
}
