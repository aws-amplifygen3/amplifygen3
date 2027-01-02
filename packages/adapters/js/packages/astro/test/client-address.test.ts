import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "node:http";
import {
  incomingAddress,
  viewerAddress,
  attachClientAddress,
  copyClientAddress,
  clientAddressOf,
} from "../src/runtime/client-address";

afterEach(() => vi.unstubAllEnvs());
describe("client address trust boundary", () => {
  it.each([
    ["198.51.100.10:46532", "198.51.100.10"],
    ["[2001:db8::1]:443", "2001:db8::1"],
    ["2001:db8::1:443", "2001:db8::1"],
    ["[::ffff:192.0.2.1]:1234", "::ffff:192.0.2.1"],
    [undefined, undefined],
    ["", undefined],
    ["198.51.100.10", undefined],
    ["host:443", undefined],
    ["198.51.100.10:65536", undefined],
    ["198.51.100.10:-1", undefined],
    ["198.51.100.10:443, 192.0.2.1:443", undefined],
  ])("parses %s without accepting a forwarding chain", (header, expected) => {
    expect(viewerAddress(header)).toBe(expected);
  });
  function request(header: string | string[] | undefined, peer = "127.0.0.1") {
    return {
      headers: {
        "cloudfront-viewer-address": header,
        "x-forwarded-for": "192.0.2.1",
      },
      socket: { remoteAddress: peer },
    } as unknown as IncomingMessage;
  }
  it("ignores caller-supplied headers outside managed compute", () => {
    vi.stubEnv("AWS_LAMBDA_RUNTIME_API", "");
    expect(incomingAddress(request("198.51.100.10:443"))).toBe("127.0.0.1");
  });
  it("uses the managed ingress viewer instead of an internal socket hop", () => {
    vi.stubEnv("AWS_LAMBDA_RUNTIME_API", "runtime:9001");
    expect(incomingAddress(request("198.51.100.10:443", "10.0.0.1"))).toBe(
      "198.51.100.10",
    );
  });
  it.each([undefined, "invalid", ["198.51.100.10:443", "192.0.2.1:443"]])(
    "falls back to the socket for an absent or invalid viewer header: %s",
    (header) => {
      vi.stubEnv("AWS_LAMBDA_RUNTIME_API", "runtime:9001");
      expect(incomingAddress(request(header))).toBe("127.0.0.1");
    },
  );
  it("does not invent an address when neither source is valid", () => {
    expect(incomingAddress(request(undefined, "invalid"))).toBeUndefined();
  });
  it("copies metadata without putting it in an HTTP header", () => {
    const original = attachClientAddress(
      new Request("http://localhost"),
      "::1",
    );
    const clone = new Request(original);
    expect(clientAddressOf(clone)).toBeUndefined();
    copyClientAddress(original, clone);
    expect(clientAddressOf(clone)).toBe("::1");
    expect([...clone.headers]).toEqual([]);
  });
});
