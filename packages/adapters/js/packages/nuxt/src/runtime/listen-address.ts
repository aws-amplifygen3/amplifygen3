/**
 * Where the Nuxt compute should listen.
 *
 * The hosting runtime assigns each compute its address through
 * `AWS_LAMBDA_HTTP_ENDPOINT` (`host:port`); a server bound anywhere else is
 * unreachable, so a malformed value throws rather than falling back to an
 * address the runtime would never route to. Without the variable:
 *   1. `HOST` / `PORT` (Nitro's node-server convention, for running the
 *      compute by hand)
 *   2. `0.0.0.0:3000`
 *
 * Compiled by the application's nitro/rollup build without a TypeScript
 * transform, so this file is plain JavaScript.
 */
export function resolveListenAddress(env) {
  const endpoint = env.AWS_LAMBDA_HTTP_ENDPOINT;
  if (typeof endpoint === "string" && endpoint.length > 0) {
    const lastColon = endpoint.lastIndexOf(":");
    const host = lastColon > 0 ? endpoint.slice(0, lastColon) : "";
    const portText = lastColon > 0 ? endpoint.slice(lastColon + 1) : "";
    // The port must be all digits: `Number("")` is 0 and `Number(" 1")` is 1,
    // and a bare IPv6 address like `::1` would otherwise split into host `:`
    // and port 1.
    const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
    if (host && !/^:+$/.test(host) && isValidPort(port)) {
      return { host, port };
    }
    throw new Error(
      `[nuxt] Invalid AWS_LAMBDA_HTTP_ENDPOINT "${endpoint}": expected "host:port" with a port between 1 and 65535.`,
    );
  }

  const port = Number.parseInt(env.PORT || "3000", 10);
  const host = env.HOST || "0.0.0.0";
  return { host, port: isValidPort(port) ? port : 3000 };
}

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
