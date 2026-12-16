import { describe, it, expect, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { MiddlewareConfig } from "../types.js";
import {
  applyRequestModifications,
  applyResponseHeaderOps,
  decodeOutcome,
  isReservedRequestHeader,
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

  describe("router-style has/missing patterns", () => {
    const anchored: MiddlewareConfig = {
      computeName: "middleware",
      includeBody: false,
      matcher: [
        {
          source: "^/.*$",
          has: [
            {
              headers: { "^x-ver$": "^v(\\d+)$" },
              query: { "^mw$": "^(?:1)$" },
            },
          ],
        },
      ],
    };

    it.each([
      { name: "full match", url: "/p?mw=1", ver: "v12", expected: true },
      { name: "value suffix", url: "/p?mw=1", ver: "v12x", expected: false },
      { name: "query suffix", url: "/p?mw=1+", ver: "v12", expected: false },
      { name: "missing query", url: "/p", ver: "v12", expected: false },
    ])("has: $name", ({ url, ver, expected }) => {
      expect(matchesMiddleware(anchored, fakeReq(url, { "x-ver": ver }))).toBe(
        expected,
      );
    });

    it("a missing entry with two keys rejects when either key matches", () => {
      const config: MiddlewareConfig = {
        computeName: "middleware",
        includeBody: false,
        matcher: [
          {
            source: "^/.*$",
            missing: [{ headers: { "^x-a$": ".+", "^x-b$": ".+" } }],
          },
        ],
      };
      expect(matchesMiddleware(config, fakeReq("/p", { "x-a": "1" }))).toBe(
        false,
      );
      expect(matchesMiddleware(config, fakeReq("/p", { "x-c": "1" }))).toBe(
        true,
      );
    });

    it("a missing entry with a header key and a query key rejects when only the query key matches", () => {
      const config: MiddlewareConfig = {
        computeName: "middleware",
        includeBody: false,
        matcher: [
          {
            source: "^/.*$",
            missing: [{ headers: { "^x-a$": ".+" }, query: { "^q$": ".+" } }],
          },
        ],
      };

      expect(matchesMiddleware(config, fakeReq("/p?q=1"))).toBe(false);
      expect(matchesMiddleware(config, fakeReq("/p"))).toBe(true);
    });

    it("treats a pattern JS cannot compile as not matching", () => {
      const config: MiddlewareConfig = {
        computeName: "middleware",
        includeBody: false,
        matcher: [
          {
            source: "^/.*$",
            has: [{ headers: { "^x-a$": "(" } }],
          },
          {
            source: "^/other$",
            missing: [{ headers: { "^x-a$": "(" } }],
          },
        ],
      };

      expect(matchesMiddleware(config, fakeReq("/p", { "x-a": "1" }))).toBe(
        false,
      );
      expect(matchesMiddleware(config, fakeReq("/other", { "x-a": "1" }))).toBe(
        true,
      );
    });

    it("matches each repeated header line on its own", () => {
      const config: MiddlewareConfig = {
        computeName: "middleware",
        includeBody: false,
        matcher: [
          {
            source: "^/.*$",
            has: [{ headers: { "^x-mode$": "^(?:open)$" } }],
          },
        ],
      };
      const req = {
        url: "/p",
        method: "GET",
        headers: { "x-mode": "closed, open" },
        headersDistinct: { "x-mode": ["closed", "open"] },
      } as unknown as IncomingMessage;

      expect(matchesMiddleware(config, req)).toBe(true);
    });

    it("missing a cookie pattern keyed on the lowercase cookie header", () => {
      const missingCookie: MiddlewareConfig = {
        computeName: "middleware",
        includeBody: false,
        matcher: [
          {
            source: "^/.*$",
            missing: [
              { headers: { "^cookie$": "(?:^|;\\s*)gate=on\\s*(?:;|$)" } },
            ],
          },
        ],
      };
      expect(
        matchesMiddleware(missingCookie, fakeReq("/p", { cookie: "gate=on" })),
      ).toBe(false);
      expect(
        matchesMiddleware(missingCookie, fakeReq("/p", { cookie: "a=1" })),
      ).toBe(true);
    });

    it("reads a (?i) prefix as a case-insensitive flag", () => {
      const hostOnly: MiddlewareConfig = {
        computeName: "middleware",
        includeBody: false,
        matcher: [
          {
            source: "^/.*$",
            has: [{ headers: { "^host$": "(?i)^example\\.com(?::\\d+)?$" } }],
          },
        ],
      };
      expect(
        matchesMiddleware(
          hostOnly,
          fakeReq("/p", { host: "Example.COM:3000" }),
        ),
      ).toBe(true);
      expect(
        matchesMiddleware(hostOnly, fakeReq("/p", { host: "example.org" })),
      ).toBe(false);
    });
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

  it("decodes set directives on both sides", () => {
    const outcome = decodeOutcome(
      {
        statusCode: 200,
        headers: {
          "x-amplify-middleware-result": "modifiedRequest",
          "x-amplify-middleware-req-0-header-set-x-auth": "injected",
          "x-amplify-middleware-res-1-header-set-x-proxy": "hit",
        },
      },
      Buffer.from(""),
    );
    expect(outcome).toMatchObject({
      requestHeaderOps: [
        { seq: 0, op: "set", name: "x-auth", value: "injected" },
      ],
      responseHeaderOps: [{ seq: 1, op: "set", name: "x-proxy", value: "hit" }],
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
        { seq: 1, op: "remove", name: "X-Old", value: "1" },
      ],
      responseHeaderOps: [],
    });
    expect(req.url).toBe("/weather/reykjavik");
    expect(req.method).toBe("POST");
    expect(req.headers).toEqual({ host: "h", "x-auth": "injected" });
  });

  it("deletes a header through set-to-empty then remove", () => {
    const outcome = decodeOutcome(
      {
        statusCode: 200,
        headers: {
          "x-amplify-middleware-result": "modifiedRequest",
          "x-amplify-middleware-req-1-header-remove-x-drop": "",
          "x-amplify-middleware-req-0-header-set-x-drop": "",
        },
      },
      Buffer.from(""),
    );
    if (outcome.kind !== "modifiedRequest") {
      throw new Error("expected modifiedRequest");
    }
    const req = fakeReq("/x", { "x-drop": "1", "x-keep": "2" });
    applyRequestModifications(req, outcome);
    expect(req.headers).toEqual({ "x-keep": "2" });
  });

  it("replaces an existing header value on set", () => {
    const req = fakeReq("/x", { "x-auth": "from-client" });
    applyRequestModifications(req, {
      kind: "modifiedRequest",
      requestHeaderOps: [
        { seq: 0, op: "set", name: "x-auth", value: "from-mw" },
      ],
      responseHeaderOps: [],
    });
    expect(req.headers["x-auth"]).toBe("from-mw");
  });

  it("removes only a value equal to the op's, as the router does", () => {
    // The router's remove is remove-first-matching-value: `remove ""` alone leaves a
    // client's non-empty value in place, which is why adapters send `set ""` first.
    const req = fakeReq("/x", { "x-client": "forged" });
    applyRequestModifications(req, {
      kind: "modifiedRequest",
      requestHeaderOps: [{ seq: 0, op: "remove", name: "x-client", value: "" }],
      responseHeaderOps: [],
    });
    expect(req.headers["x-client"]).toBe("forged");
  });

  it("drops edits to router-reserved request headers and applies the rest", () => {
    // The platform router refuses these edits and forwards the request without
    // them; a middleware relying on one must fail here, not only once deployed.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const outcome = decodeOutcome(
        {
          statusCode: 200,
          headers: {
            "x-amplify-middleware-result": "modifiedRequest",
            "x-amplify-middleware-req-0-header-set-x-amplify-astro-locals":
              "payload.sig",
            "x-amplify-middleware-req-1-header-set-X-Amplify-Route-Hint": "S3",
            "x-amplify-middleware-req-2-header-set-x-deployment-id": "other",
            "x-amplify-middleware-req-3-header-set-content-length": "0",
            "x-amplify-middleware-req-4-header-set-amplify-astro-locals":
              "payload.sig",
            "x-amplify-middleware-req-5-header-set-x-custom": "added",
          },
        },
        Buffer.from(""),
      );
      if (outcome.kind !== "modifiedRequest") {
        throw new Error("expected modifiedRequest");
      }
      const req = fakeReq("/x", {
        "x-deployment-id": "dep-1",
        "content-length": "7",
      });
      applyRequestModifications(req, outcome);
      expect(req.headers).toEqual({
        "x-deployment-id": "dep-1",
        "content-length": "7",
        "amplify-astro-locals": "payload.sig",
        "x-custom": "added",
      });
      expect(warn.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
        '"x-amplify-astro-locals"',
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("isReservedRequestHeader", () => {
  it.each([
    ["x-amplify-anything", true],
    ["X-Amplify-Astro-Locals", true],
    ["x-project-id", true],
    ["Transfer-Encoding", true],
    ["x-amplify", false],
    ["amplify-astro-locals", false],
    ["x-auth", false],
    ["cookie", false],
  ])("%s -> %s", (name, reserved) => {
    expect(isReservedRequestHeader(name)).toBe(reserved);
  });
});

describe("applyResponseHeaderOps", () => {
  it("replaces the origin's value on set", () => {
    const values = new Map<string, string>([["vary", "origin"]]);
    const res = {
      getHeader: (name: string) => values.get(name.toLowerCase()),
      setHeader: (name: string, value: string) =>
        values.set(name.toLowerCase(), value),
      removeHeader: (name: string) => values.delete(name.toLowerCase()),
    } as unknown as ServerResponse;
    applyResponseHeaderOps(res, [
      { seq: 0, op: "set", name: "vary", value: "accept" },
    ]);
    expect(values.get("vary")).toBe("accept");
  });
});
