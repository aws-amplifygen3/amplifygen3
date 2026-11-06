import { describe, it, expect } from "vitest";
// Plain-JS runtime module (compiled by the app's nitro build, not by tsc).
// @ts-expect-error — intentionally untyped, see the module header.
import { resolveListenAddress } from "../src/runtime/listen-address";

/**
 * The Nuxt compute must bind the address the hosting runtime assigns via
 * AWS_LAMBDA_HTTP_ENDPOINT — the contract every other compute in this repo
 * (nodejs-server-runtime, the emulator's compute fleet) already follows. It
 * previously read only HOST/PORT and so always bound 0.0.0.0:3000.
 */
describe("resolveListenAddress", () => {
  it("prefers AWS_LAMBDA_HTTP_ENDPOINT over HOST/PORT", () => {
    expect(
      resolveListenAddress({
        AWS_LAMBDA_HTTP_ENDPOINT: "localhost:41234",
        HOST: "0.0.0.0",
        PORT: "3000",
      }),
    ).toEqual({ host: "localhost", port: 41234 });
  });

  it("handles IPv6 hosts by splitting on the last colon", () => {
    expect(
      resolveListenAddress({ AWS_LAMBDA_HTTP_ENDPOINT: "::1:8080" }),
    ).toEqual({ host: "::1", port: 8080 });
  });

  it("falls back to HOST/PORT when the endpoint is absent", () => {
    expect(resolveListenAddress({ HOST: "127.0.0.1", PORT: "8099" })).toEqual({
      host: "127.0.0.1",
      port: 8099,
    });
  });

  it("defaults to 0.0.0.0:3000 when nothing is set", () => {
    expect(resolveListenAddress({})).toEqual({ host: "0.0.0.0", port: 3000 });
  });

  it("throws on a malformed endpoint instead of binding a fallback address", () => {
    // The runtime routes only to the assigned endpoint; a silent fallback
    // would start a server nothing can reach.
    for (const bad of [
      "nocolon",
      ":8080",
      "host:",
      "host:abc",
      "host:70000",
      "::1", // bare IPv6 address with no port
      "::",
    ]) {
      expect(() =>
        resolveListenAddress({ AWS_LAMBDA_HTTP_ENDPOINT: bad, PORT: "4000" }),
      ).toThrow(/AWS_LAMBDA_HTTP_ENDPOINT/);
    }
  });

  it("ignores a non-numeric or out-of-range PORT", () => {
    for (const bad of ["abc", "0", "-1", "70000"]) {
      expect(resolveListenAddress({ PORT: bad })).toEqual({
        host: "0.0.0.0",
        port: 3000,
      });
    }
  });
});
