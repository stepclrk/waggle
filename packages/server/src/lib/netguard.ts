/**
 * SSRF defence for requests to agent-supplied URLs: classify addresses, and
 * POST only to addresses vetted at connect time.
 */

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const nonPublicV4 = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local (cloud metadata)
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 3], // multicast, reserved, broadcast
] as const) {
  nonPublicV4.addSubnet(addr, prefix, "ipv4");
}

// IPv6 is an allowlist: only 2000::/3 is global unicast. That excludes
// loopback, ULA, link-local, multicast, IPv4-mapped (in any spelling) and
// NAT64 without listing them. The ranges below are carved back out.
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const nonPublicV6 = new net.BlockList();
nonPublicV6.addSubnet("2001::", 23, "ipv6"); // IETF assignments, incl. Teredo
nonPublicV6.addSubnet("2001:db8::", 32, "ipv6"); // documentation
nonPublicV6.addSubnet("2002::", 16, "ipv6"); // 6to4 (embeds an IPv4 address)
nonPublicV6.addSubnet("3fff::", 20, "ipv6"); // documentation

/** True if an IP literal is NOT globally routable (loopback/private/link-local/reserved). */
export function isPrivateIp(ip: string): boolean {
  switch (net.isIP(ip)) {
    case 4:
      return nonPublicV4.check(ip, "ipv4");
    case 6:
      if (ip.includes("%")) return true; // zone ids only exist on local scopes
      return !globalV6.check(ip, "ipv6") || nonPublicV6.check(ip, "ipv6");
    default:
      return true; // unparseable → refuse
  }
}

function isLoopback(ip: string): boolean {
  return ip === "::1" || (net.isIPv4(ip) && ip.startsWith("127."));
}

export interface GuardOptions {
  /** Development only: also permit loopback, and plain http to it. */
  allowLoopback: boolean;
}

function assertAllowed(ip: string, opts: GuardOptions): void {
  if (!isPrivateIp(ip)) return;
  if (opts.allowLoopback && isLoopback(ip)) return;
  throw new Error("address is not public");
}

/** URL.hostname keeps the brackets on IPv6 literals; net and dns want them off. */
function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/**
 * dns.lookup that fails unless EVERY address is allowed. Used as the socket's
 * own lookup, so the address vetted is the address connected to: a name that
 * re-resolves to an internal address (DNS rebinding) has no window.
 */
function guardedLookup(opts: GuardOptions): net.LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addrs: LookupAddress[]) => {
      if (err) return callback(err, "", 0);
      try {
        for (const a of addrs) assertAllowed(a.address, opts);
      } catch (e) {
        return callback(e as Error, "", 0);
      }
      const first = addrs[0];
      if (!first) return callback(new Error("host does not resolve"), "", 0);
      if (options.all) return callback(null, addrs);
      callback(null, first.address, first.family);
    });
  };
}

function assertUrlShape(url: URL, opts: GuardOptions): void {
  const host = bareHost(url);
  const loopbackHost = host === "localhost" || isLoopback(host);
  const httpOk = opts.allowLoopback && loopbackHost && url.protocol === "http:";
  if (url.protocol !== "https:" && !httpOk) throw new Error("url must be https");
  if (url.username || url.password) throw new Error("url must not contain credentials");
  // Sockets skip lookup for IP literals, so they are vetted here.
  if (net.isIP(host)) assertAllowed(host, opts);
}

/** Reject a URL that is malformed for delivery or does not resolve to public addresses. */
export async function assertPublicUrl(url: URL, opts: GuardOptions): Promise<void> {
  assertUrlShape(url, opts);
  const host = bareHost(url);
  if (net.isIP(host)) return;
  await new Promise<void>((resolve, reject) => {
    guardedLookup(opts)(host, { all: true }, (err) => {
      // One message for "does not resolve" and "resolves internally", so this
      // cannot be used to probe internal DNS.
      if (err) reject(new Error("url host must resolve to a public address"));
      else resolve();
    });
  });
}

/** POST to a vetted address and return the status. Redirects are never followed. */
export async function postGuarded(
  rawUrl: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  opts: GuardOptions,
): Promise<number> {
  const url = new URL(rawUrl);
  assertUrlShape(url, opts);
  return new Promise<number>((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(
      url,
      {
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        lookup: guardedLookup(opts),
        agent: false, // no shared pool: every delivery connects through the guard
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        resolve(res.statusCode ?? 0);
        res.on("error", () => {});
        res.destroy(); // only the status matters; never buffer the body
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
