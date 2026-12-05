import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import {
  detectResponseType,
  translateRedirect,
  translateRewrite,
  translateNext,
  createHandler,
  REWRITE_METHOD_HEADER,
  type MiddlewareFn,
} from "../src/runtime/middleware-adapter";
import {
  createMiddlewareHttpServer,
  type FetchHandler,
} from "../src/runtime/middleware-http-server";

// --- Helpers ---

/** Make an HTTP request to a local server and return status + headers + body. */
function httpGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method: "GET", headers },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString()));
        res.on("end", () =>
          resolve({ status: res.statusCode!, headers: res.headers, body }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Start a server on a random port and return the port + close function. */
function listenOnRandomPort(
  server: http.Server,
): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address() as { port: number };
      resolve({
        port: addr.port,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

// --- Unit Tests: detectResponseType ---

describe("middleware adapter", () => {
  describe("detectResponseType", () => {
    it("should identify redirect (Location + 3xx status)", () => {
      const response = new Response(null, {
        status: 302,
        headers: { Location: "/new-path" },
      });
      expect(detectResponseType(response)).toBe("redirect");
    });

    it("should identify redirect for 301 status", () => {
      const response = new Response(null, {
        status: 301,
        headers: { Location: "/permanent" },
      });
      expect(detectResponseType(response)).toBe("redirect");
    });

    it("should identify redirect for 307 status", () => {
      const response = new Response(null, {
        status: 307,
        headers: { Location: "/temp" },
      });
      expect(detectResponseType(response)).toBe("redirect");
    });

    it("should identify redirect for 308 status", () => {
      const response = new Response(null, {
        status: 308,
        headers: { Location: "/perm" },
      });
      expect(detectResponseType(response)).toBe("redirect");
    });

    it("should identify rewrite (x-middleware-rewrite header)", () => {
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-rewrite": "http://localhost/rewritten" },
      });
      expect(detectResponseType(response)).toBe("rewrite");
    });

    it("should identify next (x-middleware-next: 1)", () => {
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-next": "1" },
      });
      expect(detectResponseType(response)).toBe("next");
    });

    it("should identify earlyResponse (default)", () => {
      const response = new Response("Forbidden", { status: 403 });
      expect(detectResponseType(response)).toBe("earlyResponse");
    });

    it("should not treat Location without 3xx as redirect", () => {
      const response = new Response(null, {
        status: 200,
        headers: { Location: "/somewhere" },
      });
      expect(detectResponseType(response)).toBe("earlyResponse");
    });
  });

  // --- Unit Tests: translateRedirect ---

  describe("translateRedirect", () => {
    it("should produce earlyResponse with Location header preserved", () => {
      const response = new Response(null, {
        status: 302,
        headers: { Location: "/new-page", "x-custom": "value" },
      });
      const result = translateRedirect(response);

      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "earlyResponse",
      );
      expect(result.headers.get("Location")).toBe("/new-page");
      expect(result.status).toBe(302);
    });

    it("should copy non-middleware headers", () => {
      const response = new Response(null, {
        status: 301,
        headers: { Location: "/dest", "x-custom-header": "hello" },
      });
      const result = translateRedirect(response);

      expect(result.headers.get("x-custom-header")).toBe("hello");
    });

    it("should not copy x-middleware-* headers", () => {
      const response = new Response(null, {
        status: 308,
        headers: {
          Location: "/dest",
          "x-middleware-next": "1",
          "x-middleware-rewrite": "http://localhost/foo",
        },
      });
      const result = translateRedirect(response);

      expect(result.headers.has("x-middleware-next")).toBe(false);
      expect(result.headers.has("x-middleware-rewrite")).toBe(false);
    });

    it("should preserve every Set-Cookie when more than one is set", () => {
      // Copying headers with `headers.set` keeps only the last Set-Cookie,
      // silently dropping cookies on redirects that write more than one.
      const headers = new Headers({ Location: "/login" });
      headers.append("set-cookie", "session=abc; Path=/; HttpOnly");
      headers.append("set-cookie", "cart=cart-1; Path=/");
      const response = new Response(null, { status: 302, headers });

      const result = translateRedirect(response);

      expect(result.headers.getSetCookie()).toEqual([
        "session=abc; Path=/; HttpOnly",
        "cart=cart-1; Path=/",
      ]);
    });
  });

  // --- Unit Tests: translateRewrite ---

  describe("translateRewrite", () => {
    it("should produce modifiedRequest with x-amplify-middleware-req-uri", () => {
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-rewrite": "http://localhost/api/data?q=1" },
      });
      const result = translateRewrite(response);

      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );
      expect(result.headers.get("x-amplify-middleware-req-uri")).toBe(
        "/api/data?q=1",
      );
      expect(result.status).toBe(200);
    });

    it("should extract only pathname + search from rewrite URL", () => {
      const response = new Response(null, {
        status: 200,
        headers: {
          "x-middleware-rewrite":
            "https://example.com/path/to/resource?key=val",
        },
      });
      const result = translateRewrite(response);

      expect(result.headers.get("x-amplify-middleware-req-uri")).toBe(
        "/path/to/resource?key=val",
      );
    });
  });

  // --- Unit Tests: translateNext ---

  describe("translateNext", () => {
    it("should produce unmodifiedRequest when no modifications", () => {
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-next": "1" },
      });
      const result = translateNext(response);

      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "unmodifiedRequest",
      );
      expect(result.status).toBe(200);
    });

    it("should produce modifiedRequest with encoded header ops when headers modified", () => {
      const response = new Response(null, {
        status: 200,
        headers: {
          "x-middleware-next": "1",
          "x-middleware-override-headers": "x-custom-auth",
          "x-middleware-request-x-custom-auth": "Bearer token123",
        },
      });
      const result = translateNext(response);

      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );
      // Should have encoded header operation
      let foundReqHeader = false;
      result.headers.forEach((value, key) => {
        if (
          key.startsWith("x-amplify-middleware-req-") &&
          key.includes("-header-set-")
        ) {
          foundReqHeader = true;
          expect(value).toBe("Bearer token123");
        }
      });
      expect(foundReqHeader).toBe(true);
    });
  });

  // --- Unit Tests: createHandler ---

  describe("createHandler", () => {
    it("should return unmodifiedRequest for null response", async () => {
      const middleware: MiddlewareFn = async () => null as unknown as Response;
      const handler = createHandler(middleware);

      const request = new Request("http://localhost/test");
      const response = await handler(request);

      expect(response.headers.get("x-amplify-middleware-result")).toBe(
        "unmodifiedRequest",
      );
      expect(response.status).toBe(200);
    });

    it("should return 500 earlyResponse on handler error", async () => {
      const middleware: MiddlewareFn = async () => {
        throw new Error("middleware crashed");
      };
      const handler = createHandler(middleware);

      // Suppress console.error during this test
      const consoleSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const request = new Request("http://localhost/test");
      const response = await handler(request);

      expect(response.status).toBe(500);
      expect(response.headers.get("x-amplify-middleware-result")).toBe(
        "earlyResponse",
      );

      consoleSpy.mockRestore();
    });

    it("should translate redirect responses correctly", async () => {
      const middleware: MiddlewareFn = async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "/redirected" },
        });
      const handler = createHandler(middleware);

      const request = new Request("http://localhost/old");
      const response = await handler(request);

      expect(response.headers.get("x-amplify-middleware-result")).toBe(
        "earlyResponse",
      );
      expect(response.headers.get("Location")).toBe("/redirected");
      expect(response.status).toBe(302);
    });

    it("should translate rewrite responses correctly", async () => {
      const middleware: MiddlewareFn = async () =>
        new Response(null, {
          status: 200,
          headers: { "x-middleware-rewrite": "http://localhost/new-path" },
        });
      const handler = createHandler(middleware);

      const request = new Request("http://localhost/old");
      const response = await handler(request);

      expect(response.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );
      expect(response.headers.get("x-amplify-middleware-req-uri")).toBe(
        "/new-path",
      );
    });

    it("should translate next responses correctly", async () => {
      const middleware: MiddlewareFn = async () =>
        new Response(null, {
          status: 200,
          headers: { "x-middleware-next": "1" },
        });
      const handler = createHandler(middleware);

      const request = new Request("http://localhost/page");
      const response = await handler(request);

      expect(response.headers.get("x-amplify-middleware-result")).toBe(
        "unmodifiedRequest",
      );
    });
  });

  // --- Unit Tests: HTTP Server (health-check and middleware invocation) ---

  describe("createMiddlewareHttpServer", () => {
    const HEALTH_PATH = "/__amplify_middleware_health";
    let serverHandle: { port: number; close: () => Promise<void> } | null =
      null;

    afterEach(async () => {
      if (serverHandle) {
        await serverHandle.close();
        serverHandle = null;
      }
    });

    it("should return 200 on health-check path without invoking middleware", async () => {
      const handler: FetchHandler = vi.fn(async () => {
        return new Response("should not be called", { status: 200 });
      });

      const server = createMiddlewareHttpServer(handler, {
        healthPath: HEALTH_PATH,
      });
      serverHandle = await listenOnRandomPort(server);

      const res = await httpGet(serverHandle.port, HEALTH_PATH);

      expect(res.status).toBe(200);
      expect(res.body).toBe("ok");
      expect(handler).not.toHaveBeenCalled();
    });

    it("should invoke middleware handler for non-health-check paths", async () => {
      const handler: FetchHandler = vi.fn(async (request: Request) => {
        return new Response(JSON.stringify({ url: request.url }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-amplify-middleware-result": "earlyResponse",
          },
        });
      });

      const server = createMiddlewareHttpServer(handler, {
        healthPath: HEALTH_PATH,
      });
      serverHandle = await listenOnRandomPort(server);

      const res = await httpGet(serverHandle.port, "/some/page");

      expect(res.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
      const body = JSON.parse(res.body);
      expect(body.url).toContain("/some/page");
    });

    it("builds the request URL from the forwarded host and scheme", async () => {
      const handler: FetchHandler = vi.fn(
        async (request: Request) => new Response(request.url),
      );

      const server = createMiddlewareHttpServer(handler, {
        healthPath: HEALTH_PATH,
      });
      serverHandle = await listenOnRandomPort(server);

      const res = await httpGet(serverHandle.port, "/dashboard", {
        "x-forwarded-host": "app.example.com",
        "x-forwarded-proto": "https",
      });

      expect(res.body).toBe("https://app.example.com/dashboard");
    });

    it("should return 500 when handler throws", async () => {
      const handler: FetchHandler = vi.fn(async () => {
        throw new Error("handler exploded");
      });

      // Suppress stderr output from the server error handler
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      const server = createMiddlewareHttpServer(handler, {
        healthPath: HEALTH_PATH,
      });
      serverHandle = await listenOnRandomPort(server);

      const res = await httpGet(serverHandle.port, "/failing-path");

      expect(res.status).toBe(500);
      expect(res.headers["x-amplify-middleware-result"]).toBe("earlyResponse");

      stderrSpy.mockRestore();
    });

    it("should still match health-check path when query string is present", async () => {
      const handler: FetchHandler = vi.fn(async () => {
        return new Response("handled", {
          status: 200,
          headers: { "x-amplify-middleware-result": "earlyResponse" },
        });
      });

      const server = createMiddlewareHttpServer(handler, {
        healthPath: HEALTH_PATH,
      });
      serverHandle = await listenOnRandomPort(server);

      // The health path check strips query params, so this should still match health
      const res = await httpGet(serverHandle.port, `${HEALTH_PATH}?foo=bar`);

      // The server splits on '?' so the path portion matches the health path
      expect(res.status).toBe(200);
      expect(res.body).toBe("ok");
    });
  });
});

// --- Property-Based Tests (migrated from fast-check to explicit cases) ---

/** Representative redirect test cases */
const redirectTestCases = [
  { status: 301, path: "/permanent" },
  { status: 302, path: "/found" },
  { status: 307, path: "/temp-redirect" },
  { status: 308, path: "/perm-redirect" },
  { status: 301, path: "/a" },
  { status: 302, path: "/deep/nested/path" },
];

/** Representative rewrite test cases */
const rewriteTestCases = [
  {
    path: "/api/data",
    query: undefined as string | undefined,
    expectedUri: "/api/data",
  },
  { path: "/rewritten", query: "?q=1", expectedUri: "/rewritten?q=1" },
  {
    path: "/proxy",
    query: "?key=val&foo=bar",
    expectedUri: "/proxy?key=val&foo=bar",
  },
  { path: "/a", query: undefined as string | undefined, expectedUri: "/a" },
  { path: "/deep/path", query: "?x=1", expectedUri: "/deep/path?x=1" },
];

/** Representative next-modified test cases */
const nextModifiedTestCases = [
  { headerName: "x-custom-auth", headerValue: "Bearer token123" },
  { headerName: "x-custom-abc", headerValue: "xyz" },
  { headerName: "x-custom-e", headerValue: "12" },
  { headerName: "x-custom-abcde", headerValue: "x1y2z" },
];

/** Representative early response statuses */
const earlyResponseStatuses = [200, 400, 401, 403, 404, 500, 503];

describe("Middleware adapter response translation", () => {
  /**
   *
   * For any Fetch API Response from Astro middleware, the adapter produces
   * the correct Amplify protocol headers based on the response type.
   */
  it("should produce correct Amplify protocol headers for any middleware response type", () => {
    // Test redirects
    for (const { status, path } of redirectTestCases) {
      const response = new Response(null, {
        status,
        headers: { Location: path },
      });
      const detected = detectResponseType(response);
      expect(detected).toBe("redirect");
      const result = translateRedirect(response);
      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "earlyResponse",
      );
      expect(result.headers.get("Location")).toBe(path);
      expect(result.status).toBe(status);
    }

    // Test rewrites
    for (const { path, query, expectedUri } of rewriteTestCases) {
      const fullUrl = `http://localhost${path}${query ?? ""}`;
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-rewrite": fullUrl },
      });
      const detected = detectResponseType(response);
      expect(detected).toBe("rewrite");
      const result = translateRewrite(response);
      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );
      expect(result.headers.get("x-amplify-middleware-req-uri")).toBe(
        expectedUri,
      );
    }

    // Test next unmodified
    {
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-next": "1" },
      });
      const detected = detectResponseType(response);
      expect(detected).toBe("next");
      const result = translateNext(response);
      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "unmodifiedRequest",
      );
    }

    // Test next modified
    for (const { headerName, headerValue } of nextModifiedTestCases) {
      const response = new Response(null, {
        status: 200,
        headers: {
          "x-middleware-next": "1",
          "x-middleware-override-headers": headerName,
          [`x-middleware-request-${headerName}`]: headerValue,
        },
      });
      const detected = detectResponseType(response);
      expect(detected).toBe("next");
      const result = translateNext(response);
      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );
      let hasOp = false;
      result.headers.forEach((_value, key) => {
        if (key.includes("-header-set-") || key.includes("-header-remove-")) {
          hasOp = true;
        }
      });
      expect(hasOp).toBe(true);
    }

    // Test early responses
    for (const status of earlyResponseStatuses) {
      const response = new Response(null, { status });
      const detected = detectResponseType(response);
      expect(detected).toBe("earlyResponse");
    }
  });
});

describe("Middleware health-check bypass", () => {
  const HEALTH_PATH = "/__amplify_middleware_health";

  /**
   *
   * For any HTTP request to the health-check path, the server responds with
   * 200 without invoking the middleware handler. For any non-health-check path,
   * the server invokes the middleware handler.
   */
  it("should bypass middleware for health-check path and invoke for all other paths", async () => {
    const testPaths = [
      { path: HEALTH_PATH, isHealth: true },
      { path: "/some-page", isHealth: false },
      { path: "/api/data", isHealth: false },
      { path: "/a", isHealth: false },
      { path: "/deep/nested/path", isHealth: false },
      { path: "/another-route", isHealth: false },
    ];

    for (const { path, isHealth } of testPaths) {
      let handlerCalled = false;
      const handler: FetchHandler = async () => {
        handlerCalled = true;
        return new Response("handled", {
          status: 200,
          headers: { "x-amplify-middleware-result": "earlyResponse" },
        });
      };

      const server = createMiddlewareHttpServer(handler, {
        healthPath: HEALTH_PATH,
      });
      const handle = await listenOnRandomPort(server);

      try {
        const res = await httpGet(handle.port, path);

        if (isHealth) {
          expect(res.status).toBe(200);
          expect(res.body).toBe("ok");
          expect(handlerCalled).toBe(false);
        } else {
          expect(handlerCalled).toBe(true);
          expect(res.status).toBe(200);
        }
      } finally {
        await handle.close();
      }
    }
  });
});

/**
 * The method of a replacement `Request`.
 *
 * Astro middleware may hand the render an entirely different request, and classic mode
 * adopts it whole — method included. The translator has to say so explicitly, because the
 * router only changes the verb when told: `x-amplify-middleware-req-method`.
 */
describe("rewritten request methods", () => {
  function rewrite(headers: Record<string, string>): Headers {
    return translateRewrite(
      new Response(null, {
        headers: { "x-middleware-rewrite": "/target", ...headers },
      }),
    ).headers;
  }

  it("emits the router's method directive", () => {
    expect(
      rewrite({ [REWRITE_METHOD_HEADER]: "POST" }).get(
        "x-amplify-middleware-req-method",
      ),
    ).toBe("POST");
  });

  it("says nothing when the method did not change", () => {
    expect(rewrite({}).get("x-amplify-middleware-req-method")).toBeNull();
  });

  it.each([
    "GET",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "OPTIONS",
    "HEAD",
    "PURGE",
  ])("passes %s through", (method) => {
    expect(
      rewrite({ [REWRITE_METHOD_HEADER]: method }).get(
        "x-amplify-middleware-req-method",
      ),
    ).toBe(method);
  });

  it("drops a value the router would answer 500 for", () => {
    // The router fails the whole request on a method it cannot parse. Losing the verb
    // beats losing the page.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const headers = rewrite({ [REWRITE_METHOD_HEADER]: "NOT A METHOD" });

      expect(headers.get("x-amplify-middleware-req-method")).toBeNull();
      expect(headers.get("x-amplify-middleware-req-uri")).toBe("/target");
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("not a valid HTTP method token"),
      );
    } finally {
      error.mockRestore();
    }
  });
});

/**
 * The runner and this translator are halves of one private protocol, and the method
 * directive proved that a half-implemented one is invisible: emitted, dropped, no
 * symptom. Anything `x-middleware-*` that reaches no translation is now said out loud.
 */
describe("directives with no translation", () => {
  const handlerFor =
    (headers: Record<string, string>): MiddlewareFn =>
    () =>
      new Response(null, { headers });

  async function warningsFor(
    headers: Record<string, string>,
  ): Promise<string[]> {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await createHandler(handlerFor(headers))(
        new Request("https://x.test/page"),
      );
      return warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
  }

  it("names a directive nothing acts on", async () => {
    const warnings = await warningsFor({
      "x-middleware-next": "1",
      "x-middleware-invented": "1",
    });

    expect(warnings.join("\n")).toContain("x-middleware-invented");
  });

  it("stays quiet for the directives it does translate", async () => {
    const warnings = await warningsFor({
      "x-middleware-rewrite": "/target",
      [REWRITE_METHOD_HEADER]: "POST",
      "x-middleware-override-headers": "x-auth",
      "x-middleware-request-x-auth": "token",
    });

    expect(warnings).toEqual([]);
  });

  it("catches a request-header directive missing from the override list", async () => {
    // Exactly the shape the lost method had: a value under the request-header prefix
    // that the extractor never reads, because only listed names are consulted.
    const warnings = await warningsFor({
      "x-middleware-next": "1",
      "x-middleware-request-x-forgotten": "value",
    });

    expect(warnings.join("\n")).toContain("x-middleware-request-x-forgotten");
  });

  it("leaves an early response alone", async () => {
    // Its headers travel to the client as written, so nothing is being dropped.
    const warnings = await warningsFor({
      "content-type": "text/plain",
      "x-middleware-invented": "1",
    });

    expect(warnings).toEqual([]);
  });
});

describe("header edits replace the existing value", () => {
  function directives(headers: Headers): [string, string][] {
    return [...headers.entries()].filter(
      ([name]) =>
        name.startsWith("x-amplify-middleware-req-") ||
        name.startsWith("x-amplify-middleware-res-"),
    );
  }

  function nextResponse(init: Record<string, string>): Response {
    return new Response(null, {
      status: 200,
      headers: { "x-middleware-next": "1", ...init },
    });
  }

  it("replaces the origin's value for a response header the middleware sets", () => {
    // `res.headers.set()` in Astro middleware overrides the page's value; a bare
    // append would leave the page's value in place as well.
    const result = translateNext(nextResponse({ "x-request-url": "/page" }));

    expect(directives(result.headers)).toEqual([
      ["x-amplify-middleware-res-0-header-set-x-request-url", "/page"],
    ]);
  });

  it("replaces the incoming value for a request header the middleware changes", () => {
    const result = translateNext(
      nextResponse({
        "x-middleware-override-headers": "x-geo-country",
        "x-middleware-request-x-geo-country": "FR",
      }),
    );

    expect(directives(result.headers)).toEqual([
      ["x-amplify-middleware-req-0-header-set-x-geo-country", "FR"],
    ]);
  });

  it("still appends each Set-Cookie so every cookie reaches the viewer", () => {
    const headers = new Headers({ "x-middleware-next": "1" });
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Path=/");
    const result = translateNext(new Response(null, { status: 200, headers }));

    expect(directives(result.headers)).toEqual([
      ["x-amplify-middleware-res-0-header-append-set-cookie", "a=1; Path=/"],
      ["x-amplify-middleware-res-1-header-append-set-cookie", "b=2; Path=/"],
    ]);
  });
});

describe("request header overrides on the wire", () => {
  function overrideResponse(init: Record<string, string>): Response {
    return new Response(null, {
      status: 200,
      headers: { "x-middleware-next": "1", ...init },
    });
  }

  function directiveList(headers: Headers): [string, string][] {
    return Array.from(headers.entries())
      .filter(([key]) => key.startsWith("x-amplify-middleware-req-"))
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  }

  it("does not delete the headers a replacement Request leaves out when the platform owns them", () => {
    const result = translateNext(
      overrideResponse({
        "x-middleware-override-headers":
          "host,content-length,x-forwarded-host,x-forwarded-proto,x-amplify-astro-locals,x-gone",
      }),
    );

    expect(directiveList(result.headers)).toEqual([
      ["x-amplify-middleware-req-0-header-set-x-gone", ""],
      ["x-amplify-middleware-req-1-header-remove-x-gone", ""],
    ]);
  });

  it("does not let middleware set the headers the platform owns", () => {
    const result = translateNext(
      overrideResponse({
        "x-middleware-override-headers": "host,x-forwarded-host,x-keep",
        "x-middleware-request-host": "other.example",
        "x-middleware-request-x-forwarded-host": "other.example",
        "x-middleware-request-x-keep": "1",
      }),
    );

    expect(directiveList(result.headers)).toEqual([
      ["x-amplify-middleware-req-0-header-set-x-keep", "1"],
    ]);
  });

  it("deletes a request header with a set to empty followed by a remove", () => {
    const result = translateNext(
      overrideResponse({ "x-middleware-override-headers": "x-delete-me" }),
    );

    expect(directiveList(result.headers)).toEqual([
      ["x-amplify-middleware-req-0-header-set-x-delete-me", ""],
      ["x-amplify-middleware-req-1-header-remove-x-delete-me", ""],
    ]);
  });
});
