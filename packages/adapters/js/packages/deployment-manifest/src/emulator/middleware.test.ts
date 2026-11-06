import { describe, it, expect } from "vitest";
import type { IncomingMessage } from "node:http";
import type { MiddlewareConfig } from "../types.js";
import {
  applyRequestModifications,
  decodeOutcome,
  matchesMiddleware,
} from "./middleware.js";

function fakeReq(
  url: string,
  headers: Record<string, string> = {},
  method = "GET",
): IncomingMessage {
  return { url, headers, method } as unknown as IncomingMessage;
}

describe("matchesMiddleware", () => {
  const config: MiddlewareConfig = {
    computeName: "middleware",
    includeBody: true,
    matcher: [
      {
        source: "^/((?!_next/static|favicon.ico).*)$",
        missing: [{ headers: { "x-prerender-revalidate": "" } }],
      },
      { source: "^/_next/data/.*$" },
    ],
  };

  it("matches paths the source regex accepts and excludes the negative lookahead", () => {
    expect(matchesMiddleware(config, fakeReq("/live"))).toBe(true);
    expect(matchesMiddleware(config, fakeReq("/_next/static/a.js"))).toBe(
      false,
    );
    expect(matchesMiddleware(config, fakeReq("/favicon.ico"))).toBe(false);
  });

  it("matches the path only, ignoring the query string", () => {
    expect(matchesMiddleware(config, fakeReq("/live?x=1"))).toBe(true);
  });

  it("honors `missing` header conditions (presence-only when value is empty)", () => {
    expect(
      matchesMiddleware(
        config,
        fakeReq("/live", { "x-prerender-revalidate": "abc" }),
      ),
    ).toBe(false);
  });

  it("honors `has` header and query conditions", () => {
    const withHas: MiddlewareConfig = {
      computeName: "middleware",
      includeBody: false,
      matcher: [
        {
          source: "^/.*$",
          has: [{ headers: { "x-flag": "on" }, query: { debug: "" } }],
        },
      ],
    };
    expect(
      matchesMiddleware(withHas, fakeReq("/a?debug=1", { "x-flag": "on" })),
    ).toBe(true);
    expect(
      matchesMiddleware(withHas, fakeReq("/a?debug=1", { "x-flag": "off" })),
    ).toBe(false);
    expect(matchesMiddleware(withHas, fakeReq("/a", { "x-flag": "on" }))).toBe(
      false,
    );
  });

  it("skips a statement whose regex is invalid", () => {
    const bad: MiddlewareConfig = {
      computeName: "m",
      includeBody: false,
      matcher: [{ source: "^/(unclosed" }],
    };
    expect(matchesMiddleware(bad, fakeReq("/x"))).toBe(false);
  });
});

describe("decodeOutcome", () => {
  it("relays an earlyResponse with protocol headers stripped", () => {
    const outcome = decodeOutcome(
      {
        statusCode: 307,
        headers: {
          "x-amplify-middleware-result": "earlyResponse",
          location: "/weather/cairo",
          "set-cookie": ["a=1", "b=2"],
        },
      },
      Buffer.from(""),
    );
    expect(outcome).toEqual({
      kind: "earlyResponse",
      status: 307,
      headers: { location: "/weather/cairo", "set-cookie": ["a=1", "b=2"] },
      body: Buffer.from(""),
    });
  });

  it("decodes a modifiedRequest rewrite with ordered header operations", () => {
    const outcome = decodeOutcome(
      {
        statusCode: 200,
        headers: {
          "x-amplify-middleware-result": "modifiedRequest",
          "x-amplify-middleware-req-uri": "/weather/reykjavik?x=1",
          "x-amplify-middleware-req-method": "POST",
          "x-amplify-middleware-res-1-header-append-x-amplify-proxy": "hit",
          "x-amplify-middleware-req-0-header-append-x-auth": "injected",
          "x-amplify-middleware-res-2-header-remove-x-powered-by": "",
        },
      },
      Buffer.from(""),
    );
    expect(outcome).toEqual({
      kind: "modifiedRequest",
      url: "/weather/reykjavik?x=1",
      method: "POST",
      requestHeaderOps: [
        { seq: 0, op: "append", name: "x-auth", value: "injected" },
      ],
      responseHeaderOps: [
        { seq: 1, op: "append", name: "x-amplify-proxy", value: "hit" },
        { seq: 2, op: "remove", name: "x-powered-by", value: "" },
      ],
    });
  });

  it("treats unmodifiedRequest and a missing result header as passthrough", () => {
    expect(
      decodeOutcome(
        {
          statusCode: 200,
          headers: { "x-amplify-middleware-result": "unmodifiedRequest" },
        },
        Buffer.from(""),
      ),
    ).toEqual({ kind: "passthrough" });
    expect(
      decodeOutcome({ statusCode: 200, headers: {} }, Buffer.from("")),
    ).toEqual({
      kind: "passthrough",
    });
  });
});

describe("applyRequestModifications", () => {
  it("rewrites url/method and applies request header ops in place", () => {
    const req = fakeReq("/mw-rewrite", { "x-old": "1", host: "h" });
    applyRequestModifications(req, {
      kind: "modifiedRequest",
      url: "/weather/reykjavik",
      method: "POST",
      requestHeaderOps: [
        { seq: 0, op: "append", name: "X-Auth", value: "injected" },
        { seq: 1, op: "remove", name: "X-Old", value: "" },
      ],
      responseHeaderOps: [],
    });
    expect(req.url).toBe("/weather/reykjavik");
    expect(req.method).toBe("POST");
    expect(req.headers).toEqual({ host: "h", "x-auth": "injected" });
  });
});
