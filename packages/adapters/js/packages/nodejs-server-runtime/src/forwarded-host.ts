import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";

/**
 * Restores the viewer's host on every incoming request. The platform sets Host
 * to the compute endpoint and carries the viewer's host in X-Forwarded-Host;
 * frameworks that build URLs or check origins from Host need it back before
 * they read the request. Call once, before the server entry is loaded.
 */
export function restoreForwardedHost(): void {
  subscribe("http.server.request.start", (message) => {
    const { request } = message as { request: IncomingMessage };
    // Several proxies may each append a value; the first is the viewer's.
    const forwardedHost = String(request.headers["x-forwarded-host"] ?? "")
      .split(",")[0]
      .trim();
    if (forwardedHost === "") return;
    request.headers.host = forwardedHost;
    const raw = request.rawHeaders;
    for (let i = 0; i < raw.length; i += 2) {
      if (raw[i].toLowerCase() === "host") raw[i + 1] = forwardedHost;
    }
  });
}
