import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createHandler,
  detectResponseType,
  translateRedirect,
  translateRewrite,
  translateNext,
  encodeHeaderOperations,
} from "../../src/opennext/runtime/middleware-adapter.js";

const mockMiddleware = vi.fn();
const handler = createHandler(mockMiddleware);

describe("detectResponseType", () => {
  it("returns redirect for 3xx with Location header", () => {
    const response = new Response(null, {
      status: 307,
      headers: { Location: "https://example.com/new" },
    });
    expect(detectResponseType(response)).toBe("redirect");
  });

  it("returns redirect for 301 permanent redirect", () => {
    const response = new Response(null, {
      status: 301,
      headers: { Location: "https://example.com/moved" },
    });
    expect(detectResponseType(response)).toBe("redirect");
  });

  it("returns rewrite when x-middleware-rewrite is set", () => {
    const response = new Response(null, {
      status: 200,
      headers: { "x-middleware-rewrite": "https://example.com/rewritten" },
    });
    expect(detectResponseType(response)).toBe("rewrite");
  });

  it("returns next when x-middleware-next is 1", () => {
    const response = new Response(null, {
      status: 200,
      headers: { "x-middleware-next": "1" },
    });
    expect(detectResponseType(response)).toBe("next");
  });

  it("returns earlyResponse for plain response without special headers", () => {
    const response = new Response("Hello", { status: 200 });
    expect(detectResponseType(response)).toBe("earlyResponse");
  });

  it("returns earlyResponse for Location header with non-3xx status", () => {
    const response = new Response(null, {
      status: 200,
      headers: { Location: "https://example.com" },
    });
    expect(detectResponseType(response)).toBe("earlyResponse");
  });
});

describe("translateRedirect", () => {
  it("sets x-amplify-middleware-result to earlyResponse", () => {
    const response = new Response(null, {
      status: 307,
      headers: { Location: "https://example.com/new" },
    });
    const result = translateRedirect(response);
    expect(result.headers.get("x-amplify-middleware-result")).toBe(
      "earlyResponse",
    );
  });

  it("preserves the Location header", () => {
    const response = new Response(null, {
      status: 307,
      headers: { Location: "https://example.com/target" },
    });
    const result = translateRedirect(response);
    expect(result.headers.get("Location")).toBe("https://example.com/target");
  });

  it("preserves the redirect status code", () => {
    for (const status of [301, 302, 307, 308]) {
      const response = new Response(null, {
        status,
        headers: { Location: "https://example.com" },
      });
      const result = translateRedirect(response);
      expect(result.status).toBe(status);
    }
  });

  it("includes additional response headers", () => {
    const response = new Response(null, {
      status: 307,
      headers: {
        Location: "https://example.com/new",
        "X-Custom-Header": "custom-value",
        "Cache-Control": "no-cache",
      },
    });
    const result = translateRedirect(response);
    expect(result.headers.get("X-Custom-Header")).toBe("custom-value");
    expect(result.headers.get("Cache-Control")).toBe("no-cache");
  });

  it("excludes x-middleware-* internal headers from output", () => {
    const response = new Response(null, {
      status: 307,
      headers: {
        Location: "https://example.com/new",
        "x-middleware-next": "1",
      },
    });
    const result = translateRedirect(response);
    expect(result.headers.has("x-middleware-next")).toBe(false);
  });

  it("preserves every Set-Cookie when middleware sets more than one", () => {
    // Copying headers with `headers.set` keeps only the last Set-Cookie, which
    // silently drops cookies on auth redirects that write both a session and a
    // cart/CSRF cookie.
    const headers = new Headers({ Location: "https://example.com/login" });
    headers.append("set-cookie", "session=abc; Path=/; HttpOnly");
    headers.append("set-cookie", "sessionCartId=cart-1; Path=/");
    const response = new Response(null, { status: 307, headers });

    const result = translateRedirect(response);

    expect(result.headers.getSetCookie()).toEqual([
      "session=abc; Path=/; HttpOnly",
      "sessionCartId=cart-1; Path=/",
    ]);
  });
});

describe("translateRewrite", () => {
  it("sets x-amplify-middleware-result to modifiedRequest", () => {
    const response = new Response(null, {
      status: 200,
      headers: { "x-middleware-rewrite": "https://example.com/rewritten" },
    });
    const result = translateRewrite(response);
    expect(result.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
  });

  it("sets x-amplify-middleware-req-uri to the rewritten path with query string", () => {
    const response = new Response(null, {
      status: 200,
      headers: {
        "x-middleware-rewrite": "https://example.com/api/data?q=test",
      },
    });
    const result = translateRewrite(response);
    expect(result.headers.get("x-amplify-middleware-req-uri")).toBe(
      "/api/data?q=test",
    );
  });

  it("returns status 200", () => {
    const response = new Response(null, {
      status: 200,
      headers: { "x-middleware-rewrite": "https://example.com/new-path" },
    });
    const result = translateRewrite(response);
    expect(result.status).toBe(200);
  });

  it("handles rewrite URL without path", () => {
    const response = new Response(null, {
      status: 200,
      headers: { "x-middleware-rewrite": "https://example.com" },
    });
    const result = translateRewrite(response);
    expect(result.headers.get("x-amplify-middleware-req-uri")).toBe("/");
  });

  it("includes request header modifications from the response", () => {
    const response = new Response(null, {
      status: 200,
      headers: {
        "x-middleware-rewrite": "https://example.com/api",
        "x-middleware-override-headers": "x-user-id",
        "x-middleware-request-x-user-id": "user-42",
      },
    });
    const result = translateRewrite(response);
    expect(result.headers.get("x-amplify-middleware-req-uri")).toBe("/api");
    expect(
      result.headers.get("x-amplify-middleware-req-1-header-append-x-user-id"),
    ).toBe("user-42");
  });

  it("includes cookie operations from the response", () => {
    const headers = new Headers();
    headers.set("x-middleware-rewrite", "https://example.com/dashboard");
    headers.append("set-cookie", "token=abc; Path=/");
    const response = new Response(null, { status: 200, headers });
    const result = translateRewrite(response);
    expect(result.headers.get("x-amplify-middleware-req-uri")).toBe(
      "/dashboard",
    );
    expect(
      result.headers.get("x-amplify-middleware-res-0-header-append-Set-Cookie"),
    ).toBe("token=abc; Path=/");
  });
});

describe("encodeHeaderOperations", () => {
  it("encodes request header appends with sequential numbers", () => {
    const reqHeaders = new Map([
      ["x-custom", { op: "append" as const, value: "val1" }],
      ["x-other", { op: "append" as const, value: "val2" }],
    ]);
    const resHeaders = new Map<
      string,
      { op: "append" | "remove"; value: string }
    >();

    const headers = encodeHeaderOperations(reqHeaders, resHeaders);
    expect(
      headers.get("x-amplify-middleware-req-0-header-append-x-custom"),
    ).toBe("val1");
    expect(
      headers.get("x-amplify-middleware-req-1-header-append-x-other"),
    ).toBe("val2");
  });

  it("encodes response header appends continuing the sequence", () => {
    const reqHeaders = new Map([
      ["x-req", { op: "append" as const, value: "reqval" }],
    ]);
    const resHeaders = new Map([
      ["x-res", { op: "append" as const, value: "resval" }],
    ]);

    const headers = encodeHeaderOperations(reqHeaders, resHeaders);
    expect(headers.get("x-amplify-middleware-req-0-header-append-x-req")).toBe(
      "reqval",
    );
    expect(headers.get("x-amplify-middleware-res-1-header-append-x-res")).toBe(
      "resval",
    );
  });

  it("encodes remove operations", () => {
    const reqHeaders = new Map([
      ["x-removed", { op: "remove" as const, value: "" }],
    ]);
    const resHeaders = new Map<
      string,
      { op: "append" | "remove"; value: string }
    >();

    const headers = encodeHeaderOperations(reqHeaders, resHeaders);
    expect(
      headers.get("x-amplify-middleware-req-0-header-remove-x-removed"),
    ).toBe("");
  });

  it("returns empty headers when no operations", () => {
    const headers = encodeHeaderOperations(new Map(), new Map());
    const entries = [...headers.entries()];
    expect(entries).toHaveLength(0);
  });

  it("uses globally sequential numbers across req and res headers", () => {
    const reqHeaders = new Map([
      ["a", { op: "append" as const, value: "1" }],
      ["b", { op: "remove" as const, value: "" }],
    ]);
    const resHeaders = new Map([["c", { op: "append" as const, value: "3" }]]);

    const headers = encodeHeaderOperations(reqHeaders, resHeaders);
    expect(headers.has("x-amplify-middleware-req-0-header-append-a")).toBe(
      true,
    );
    expect(headers.has("x-amplify-middleware-req-1-header-remove-b")).toBe(
      true,
    );
    expect(headers.has("x-amplify-middleware-res-2-header-append-c")).toBe(
      true,
    );
  });
});

describe("translateNext", () => {
  it("returns unmodifiedRequest when no modifications", () => {
    const response = new Response(null, {
      status: 200,
      headers: { "x-middleware-next": "1" },
    });
    const result = translateNext(response);
    expect(result.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });

  it("has no operation headers when unmodified", () => {
    const response = new Response(null, {
      status: 200,
      headers: { "x-middleware-next": "1" },
    });
    const result = translateNext(response);
    const opHeaders = [...result.headers.entries()].filter(([key]) =>
      key.includes("-header-"),
    );
    expect(opHeaders).toHaveLength(0);
  });

  it("returns modifiedRequest with request header additions", () => {
    const response = new Response(null, {
      status: 200,
      headers: {
        "x-middleware-next": "1",
        "x-middleware-override-headers": "x-custom",
        "x-middleware-request-x-custom": "value1",
      },
    });
    const result = translateNext(response);
    expect(result.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(
      result.headers.get("x-amplify-middleware-req-1-header-append-x-custom"),
    ).toBe("value1");
  });

  it("encodes request header removals", () => {
    const response = new Response(null, {
      status: 200,
      headers: {
        "x-middleware-next": "1",
        "x-middleware-override-headers": "x-removed",
      },
    });
    const result = translateNext(response, new Headers({ "x-removed": "1" }));
    expect(result.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(
      result.headers.get("x-amplify-middleware-req-0-header-remove-x-removed"),
    ).toBe("");
  });

  it("encodes cookies as Set-Cookie appends", () => {
    const headers = new Headers();
    headers.set("x-middleware-next", "1");
    headers.append("set-cookie", "session=abc; Path=/");
    const response = new Response(null, { status: 200, headers });

    const result = translateNext(response);
    expect(result.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(
      result.headers.get("x-amplify-middleware-res-0-header-append-Set-Cookie"),
    ).toBe("session=abc; Path=/");
  });

  it("encodes cookie deletion with past expiration", () => {
    const headers = new Headers();
    headers.set("x-middleware-next", "1");
    headers.append(
      "set-cookie",
      "session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    const response = new Response(null, { status: 200, headers });

    const result = translateNext(response);
    const cookieHeader = result.headers.get(
      "x-amplify-middleware-res-0-header-append-Set-Cookie",
    );
    expect(cookieHeader).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  });

  it("uses globally sequential numbers across req headers, res headers, and cookies", () => {
    const headers = new Headers();
    headers.set("x-middleware-next", "1");
    headers.set("x-middleware-override-headers", "x-req-header");
    headers.set("x-middleware-request-x-req-header", "reqval");
    headers.set("x-custom-response", "resval");
    headers.append("set-cookie", "token=xyz; Path=/");
    const response = new Response(null, { status: 200, headers });

    const result = translateNext(response);
    expect(
      result.headers.has(
        "x-amplify-middleware-req-1-header-append-x-req-header",
      ),
    ).toBe(true);
    expect(
      result.headers.has(
        "x-amplify-middleware-res-2-header-remove-x-custom-response",
      ),
    ).toBe(true);
    expect(
      result.headers.has(
        "x-amplify-middleware-res-3-header-append-x-custom-response",
      ),
    ).toBe(true);
    expect(
      result.headers.has("x-amplify-middleware-res-4-header-append-Set-Cookie"),
    ).toBe(true);
  });

  it("forwards x-middleware-set-cookie as a request header op", () => {
    // Next stamps the updated cookie jar onto the middleware response as
    // x-middleware-set-cookie and reads it back off the *request* to populate
    // cookies() during the render. Without forwarding it, a cookie written in
    // middleware is invisible to the page it was written for.
    const headers = new Headers();
    headers.set("x-middleware-next", "1");
    headers.set("x-middleware-set-cookie", "sessionCartId=cart-1; Path=/");
    headers.append("set-cookie", "sessionCartId=cart-1; Path=/");
    const response = new Response(null, { status: 200, headers });

    const result = translateNext(response);

    expect(result.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(
      result.headers.get(
        "x-amplify-middleware-req-1-header-append-x-middleware-set-cookie",
      ),
    ).toBe("sessionCartId=cart-1; Path=/");
    // Still sent to the browser as a real Set-Cookie.
    expect(
      result.headers.get("x-amplify-middleware-res-2-header-append-Set-Cookie"),
    ).toBe("sessionCartId=cart-1; Path=/");
  });
});

describe("handler (via createHandler)", () => {
  beforeEach(() => {
    mockMiddleware.mockReset();
  });

  it("returns unmodifiedRequest when middleware returns null", async () => {
    mockMiddleware.mockResolvedValue(null);
    const request = new Request("https://example.com/page");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
    expect(response.status).toBe(200);
  });

  it("returns unmodifiedRequest when middleware returns undefined", async () => {
    mockMiddleware.mockResolvedValue(undefined);
    const request = new Request("https://example.com/page");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });

  it("returns earlyResponse with 500 on synchronous exception", async () => {
    mockMiddleware.mockImplementation(() => {
      throw new Error("sync error");
    });
    const request = new Request("https://example.com/page");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "earlyResponse",
    );
    expect(response.status).toBe(500);
  });

  it("returns earlyResponse with 500 on rejected promise", async () => {
    mockMiddleware.mockRejectedValue(new Error("async error"));
    const request = new Request("https://example.com/page");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "earlyResponse",
    );
    expect(response.status).toBe(500);
  });

  it("handles plain Response as earlyResponse with original status", async () => {
    mockMiddleware.mockResolvedValue(
      new Response("Forbidden", {
        status: 403,
        headers: { "X-Reason": "blocked" },
      }),
    );
    const request = new Request("https://example.com/page");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "earlyResponse",
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("X-Reason")).toBe("blocked");
  });

  it("translates redirect response correctly", async () => {
    mockMiddleware.mockResolvedValue(
      new Response(null, {
        status: 308,
        headers: { Location: "https://example.com/permanent" },
      }),
    );
    const request = new Request("https://example.com/old");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "earlyResponse",
    );
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe(
      "https://example.com/permanent",
    );
  });

  it("translates rewrite response correctly", async () => {
    mockMiddleware.mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: {
          "x-middleware-rewrite": "https://example.com/internal/api",
        },
      }),
    );
    const request = new Request("https://example.com/api");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(response.headers.get("x-amplify-middleware-req-uri")).toBe(
      "/internal/api",
    );
  });

  it("translates next with modifications correctly", async () => {
    mockMiddleware.mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: {
          "x-middleware-next": "1",
          "x-middleware-override-headers": "x-user-id",
          "x-middleware-request-x-user-id": "user-123",
        },
      }),
    );
    const request = new Request("https://example.com/page");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "modifiedRequest",
    );
    expect(
      response.headers.get(
        "x-amplify-middleware-req-1-header-append-x-user-id",
      ),
    ).toBe("user-123");
  });

  it("translates unmodified next correctly", async () => {
    mockMiddleware.mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: { "x-middleware-next": "1" },
      }),
    );
    const request = new Request("https://example.com/page");
    const response = await handler(request);
    expect(response.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });

  it("preserves request URL and headers when invoking middleware", async () => {
    let capturedRequest: Request | undefined;
    mockMiddleware.mockImplementation((req: Request) => {
      capturedRequest = req;
      return new Response(null, {
        status: 200,
        headers: { "x-middleware-next": "1" },
      });
    });

    const request = new Request("https://example.com/test?q=1", {
      headers: {
        "X-Custom": "value",
        Accept: "text/html",
      },
    });
    await handler(request);

    expect(capturedRequest).toBeDefined();
    expect(capturedRequest!.url).toBe("https://example.com/test?q=1");
    expect(capturedRequest!.headers.get("X-Custom")).toBe("value");
    expect(capturedRequest!.headers.get("Accept")).toBe("text/html");
  });

  it("does not propagate exceptions to the caller", async () => {
    mockMiddleware.mockImplementation(() => {
      throw new TypeError("unexpected type");
    });
    const request = new Request("https://example.com/page");
    const response = await handler(request);
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(500);
  });

  it("logs errors to console.error when middleware throws", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("middleware boom");
    mockMiddleware.mockRejectedValue(error);
    const request = new Request("https://example.com/page");
    await handler(request);
    expect(consoleSpy).toHaveBeenCalledWith(
      "[middleware-adapter] Middleware execution failed:",
      error,
    );
    consoleSpy.mockRestore();
  });
});
