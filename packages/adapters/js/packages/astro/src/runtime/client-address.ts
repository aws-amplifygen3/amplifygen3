import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

// The HTTP shim and handler are bundled separately into the same compute process.
// A registered symbol crosses that boundary; a module-local WeakMap would not.
const ADDRESS = Symbol.for("amplify.astro.clientAddress");

/** CloudFront supplies an IP and source port, not a forwarding chain. */
export function viewerAddress(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^(?:\[([^\]]+)\]|(.+)):(\d{1,5})$/.exec(value);
  if (!match || Number(match[3]) > 65535) return undefined;
  const address = match[1] ?? match[2];
  return isIP(address) ? address : undefined;
}

/** Only Gen 3's managed ingress can authenticate the CloudFront header. */
export function incomingAddress(req: IncomingMessage): string | undefined {
  if (process.env.AWS_LAMBDA_RUNTIME_API) {
    const header = req.headers["cloudfront-viewer-address"];
    const viewer = viewerAddress(
      typeof header === "string" ? header : undefined,
    );
    if (viewer) return viewer;
  }
  const peer = req.socket.remoteAddress;
  return peer && isIP(peer) ? peer : undefined;
}

export function attachClientAddress(
  request: Request,
  address: string | undefined,
): Request {
  if (address !== undefined) Reflect.set(request, ADDRESS, address);
  return request;
}

export function clientAddressOf(request: Request): string | undefined {
  const address: unknown = Reflect.get(request, ADDRESS);
  return typeof address === "string" && isIP(address) ? address : undefined;
}

/** Fetch Request cloning does not carry adapter-owned metadata. */
export function copyClientAddress(from: Request, to: Request): void {
  attachClientAddress(to, clientAddressOf(from));
}
