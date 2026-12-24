import dns from "node:dns/promises";
import net from "node:net";

/**
 * SSRF guard for every outbound URL we fetch on a customer's behalf (their own
 * website and competitor evidence URLs proposed by the model).
 *
 * Rejects non-http(s) schemes, localhost/internal hostnames, and any hostname
 * that resolves to a private, loopback, link-local, CGNAT or reserved address.
 */
export class UnsafeUrlError extends Error {}

function isPrivateIPv4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0 && p[2] === 0) return true;
  if (a >= 224) return true; // multicast/reserved/broadcast
  return false;
}

function isPrivateIp(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fe80") || ip.startsWith("fc") || ip.startsWith("fd")) return true;
    if (ip.startsWith("ff")) return true;
    // IPv4-mapped IPv6 (::ffff:127.0.0.1)
    const v4 = ip.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4) return isPrivateIPv4(v4[1]);
    return false;
  }
  return true;
}

const BLOCKED_HOSTNAMES = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i;

/** Throws UnsafeUrlError unless the URL is a public http(s) endpoint. */
export async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(`Invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeUrlError(`Only http(s) URLs can be fetched: ${rawUrl}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new UnsafeUrlError(`URL has no hostname: ${rawUrl}`);
  if (BLOCKED_HOSTNAMES.test(host)) throw new UnsafeUrlError(`Refusing to fetch internal host: ${host}`);

  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new UnsafeUrlError(`Refusing to fetch private address: ${host}`);
    return url;
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    // Cannot resolve → caller treats as unreachable; not an SSRF risk.
    return url;
  }
  for (const r of resolved) {
    if (isPrivateIp(r.address)) {
      throw new UnsafeUrlError(`Refusing to fetch ${host}: resolves to private address ${r.address}`);
    }
  }
  return url;
}
