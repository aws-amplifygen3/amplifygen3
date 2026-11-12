import dns from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, isIP } from "node:net";

/**
 * Addresses that are never a public image origin: loopback, unspecified,
 * private (RFC 1918, fc00::/7), link-local (169.254/16, fe80::/10),
 * carrier-grade NAT (100.64/10), multicast (224/4, ff00::/8), the reserved
 * block that holds limited broadcast (240/4), and the IPv4-mapped forms of
 * each IPv4 range.
 * `BlockList` compares parsed addresses, so textual variants (`::ffff:7f00:1`
 * and `::ffff:127.0.0.1` are the same address) are classified alike.
 */
const NON_PUBLIC = new BlockList();
NON_PUBLIC.addSubnet("0.0.0.0", 8, "ipv4");
NON_PUBLIC.addSubnet("10.0.0.0", 8, "ipv4");
NON_PUBLIC.addSubnet("100.64.0.0", 10, "ipv4");
NON_PUBLIC.addSubnet("127.0.0.0", 8, "ipv4");
NON_PUBLIC.addSubnet("169.254.0.0", 16, "ipv4");
NON_PUBLIC.addSubnet("172.16.0.0", 12, "ipv4");
NON_PUBLIC.addSubnet("192.168.0.0", 16, "ipv4");
NON_PUBLIC.addSubnet("224.0.0.0", 4, "ipv4"); // multicast
NON_PUBLIC.addSubnet("240.0.0.0", 4, "ipv4"); // reserved, incl. 255.255.255.255
NON_PUBLIC.addSubnet("::", 128, "ipv6");
NON_PUBLIC.addSubnet("::1", 128, "ipv6");
NON_PUBLIC.addSubnet("fc00::", 7, "ipv6");
NON_PUBLIC.addSubnet("fe80::", 10, "ipv6");
NON_PUBLIC.addSubnet("ff00::", 8, "ipv6"); // multicast
// IPv4-mapped (::ffff:0:0/96): the embedded IPv4 is what matters. BlockList
// checks an IPv4-mapped address against the ipv4 rules when given as such, so
// the mapped range is expanded explicitly to cover both textual forms.
for (const [addr, bits] of [
  ["::ffff:0.0.0.0", 104],
  ["::ffff:10.0.0.0", 104],
  ["::ffff:100.64.0.0", 106],
  ["::ffff:127.0.0.0", 104],
  ["::ffff:169.254.0.0", 112],
  ["::ffff:172.16.0.0", 108],
  ["::ffff:192.168.0.0", 112],
  ["::ffff:224.0.0.0", 100],
  ["::ffff:240.0.0.0", 100],
] as const) {
  NON_PUBLIC.addSubnet(addr, bits, "ipv6");
}

/** True for a public unicast address literal (v4 or v6). */
export function isPublicAddress(address: string): boolean {
  const literal = address.replace(/^\[|\]$/g, "");
  const family = isIP(literal);
  if (family === 0) return false;
  return !NON_PUBLIC.check(literal, family === 4 ? "ipv4" : "ipv6");
}

/**
 * Resolves `hostname` once and returns one of its addresses when every
 * address it resolves to is public unicast; `undefined` when it does not
 * resolve or any address is non-public. The caller must connect to the
 * returned address rather than resolve the name again, or a name whose
 * answer changes between the check and the connection (DNS rebinding)
 * defeats the check.
 */
export async function resolvePublicAddress(
  hostname: string,
): Promise<string | undefined> {
  const literal = hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal)) return isPublicAddress(literal) ? literal : undefined;
  let addresses: string[];
  try {
    addresses = (await dns.lookup(literal, { all: true })).map(
      (a) => a.address,
    );
  } catch {
    return undefined;
  }
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    return undefined;
  }
  return addresses[0];
}

/** True when `hostname` resolves only to public unicast addresses. */
export async function resolvesToPublicAddress(
  hostname: string,
): Promise<boolean> {
  return (await resolvePublicAddress(hostname)) !== undefined;
}

export interface PinnedResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/**
 * GET `url`, connecting to `address` instead of resolving the URL's host
 * again, while sending the URL's host in the Host header and TLS SNI so the
 * origin serves the right site. Redirects are not followed: the caller
 * vetted this host, not whatever it points at.
 */
export function fetchPinned(
  url: URL,
  address: string,
  { timeoutMs = 10_000 }: { timeoutMs?: number } = {},
): Promise<PinnedResponse> {
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const family = isIP(address) === 6 ? 6 : 4;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      url,
      {
        method: "GET",
        // Resolve the URL's hostname to the vetted address, never to DNS. Node
        // asks with `all: true` and expects an array in that case.
        lookup: ((_host: string, opts: { all?: boolean }, cb: Function) =>
          opts.all
            ? cb(null, [{ address, family }])
            : cb(
                null,
                address,
                family,
              )) as unknown as http.RequestOptions["lookup"],
        servername: isHttps ? url.hostname : undefined,
        headers: { host: url.host },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("upstream timed out")));
    req.on("error", reject);
    req.end();
  });
}
