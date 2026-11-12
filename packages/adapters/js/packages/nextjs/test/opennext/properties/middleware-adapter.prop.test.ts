import { describe, it, expect, vi, beforeEach } from "vitest";

import {
  createHandler,
  detectResponseType,
  translateRedirect,
  translateRewrite,
  translateNext,
  encodeHeaderOperations,
} from "../../../src/opennext/runtime/middleware-adapter.js";

const mockMiddleware = vi.fn();
const handler = createHandler(mockMiddleware);

const redirectStatusCodes = [301, 302, 307, 308];

const redirectUrls = [
  "https://example.com/new",
  "https://example.com/path/to/page",
  "https://other.com",
  "/relative/path",
  "https://example.com/path?query=1&other=2",
  "https://example.com/with-port:8080/path",
  "https://example.com/encoded%20path",
  "https://example.com/hash#section",
  "https://example.com/",
];

const additionalHeaderSets: Record<string, string>[] = [
  {},
  { "Cache-Control": "no-cache" },
  { "X-Custom": "value", "X-Other": "other" },
  { "Content-Type": "text/html", "X-Request-Id": "abc-123" },
  { "X-Forwarded-For": "1.2.3.4", "X-Frame-Options": "DENY", Vary: "Accept" },
];

const rewriteUrls = [
  "https://example.com/api/data",
  "https://example.com/internal/route",
  "https://example.com/",
  "https://example.com/path/to/resource",
  "https://example.com/api/data?q=test&page=1",
  "https://example.com/rewritten",
  "https://example.com/a/b/c/d/e",
  "https://example.com/with-dash",
  "https://example.com/with_underscore",
  "https://example.com/CaseSensitive/Path",
];

const headerNames = [
  "x-custom",
  "x-user-id",
  "x-trace-id",
  "authorization",
  "accept-language",
  "x-forwarded-for",
  "x-request-id",
  "x-correlation-id",
];

const headerValues = [
  "value1",
  "some-long-value-with-dashes",
  "123456",
  "Bearer token123",
  "en-US,en;q=0.9",
  "text/html",
  "",
  "special=chars&more",
];

const cookieValues = [
  "session=abc; Path=/",
  "token=xyz; Path=/; HttpOnly",
  "pref=dark; Path=/; Max-Age=3600",
  "session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  "id=123; Path=/; Secure; SameSite=Strict",
  "lang=en; Path=/; Domain=.example.com",
];

const requestUrls = [
  "https://example.com/page",
  "https://example.com/api/data?q=test",
  "https://example.com/",
  "https://example.com/path/to/resource",
  "https://example.com:8080/port-path",
  "https://sub.domain.example.com/nested",
  "https://example.com/with%20spaces",
  "https://example.com/a?b=1&c=2&d=3",
  "https://example.com/trailing/",
];

const requestHeaderSets: Record<string, string>[] = [
  { Accept: "text/html" },
  { "Content-Type": "application/json", Authorization: "Bearer abc" },
  { "X-Custom": "value", "Accept-Language": "en-US", "X-Request-Id": "req-1" },
  { Host: "example.com" },
  {
    "User-Agent": "TestAgent/1.0",
    Cookie: "session=abc",
    "X-Forwarded-For": "1.2.3.4",
  },
];

const errorTypes = [
  { name: "TypeError", create: () => new TypeError("type error") },
  { name: "RangeError", create: () => new RangeError("range error") },
  { name: "custom Error", create: () => new Error("custom error message") },
  { name: "string throw", create: () => "string error" as unknown as Error },
  { name: "null throw", create: () => null as unknown as Error },
  { name: "SyntaxError", create: () => new SyntaxError("bad syntax") },
  { name: "ReferenceError", create: () => new ReferenceError("not defined") },
  { name: "URIError", create: () => new URIError("bad URI") },
];

const plainResponseStatusCodes = [200, 201, 400, 401, 403, 404, 500, 502, 503];

const plainResponseHeaderSets: Record<string, string>[] = [
  {},
  { "Content-Type": "text/plain" },
  { "X-Reason": "blocked", "Content-Type": "application/json" },
  { "Retry-After": "120", "X-RateLimit-Remaining": "0" },
  { "WWW-Authenticate": 'Bearer realm="api"' },
];

describe("Redirect translation preserves status, Location, and additional headers", () => {
  /**
   *
   * For any NextResponse.redirect() with any valid redirect URL, any redirect
   * status code (301, 302, 307, 308), and any set of additional response headers,
   * the Middleware_Adapter_Wrapper SHALL produce a response with
   * x-amplify-middleware-result set to earlyResponse, the HTTP status code matching
   * the redirect's status code, a Location header matching the redirect target URL,
   * and all additional response headers present.
   */
  for (const status of redirectStatusCodes) {
    for (const url of redirectUrls) {
      for (const extraHeaders of additionalHeaderSets) {
        const headerDesc = Object.keys(extraHeaders).join(",") || "none";
        it(`status=${status}, url="${url}", extra=[${headerDesc}]`, () => {
          const allHeaders: Record<string, string> = {
            Location: url,
            ...extraHeaders,
          };
          const response = new Response(null, { status, headers: allHeaders });

          expect(detectResponseType(response)).toBe("redirect");

          const result = translateRedirect(response);

          expect(result.headers.get("x-amplify-middleware-result")).toBe(
            "earlyResponse",
          );
          expect(result.status).toBe(status);
          expect(result.headers.get("Location")).toBe(url);

          for (const [key, value] of Object.entries(extraHeaders)) {
            expect(result.headers.get(key)).toBe(value);
          }
        });
      }
    }
  }
});

describe("Rewrite translation produces modifiedRequest with correct URI", () => {
  /**
   *
   * For any NextResponse.rewrite() with any valid rewrite URL, the
   * Middleware_Adapter_Wrapper SHALL produce a response with
   * x-amplify-middleware-result set to modifiedRequest and
   * x-amplify-middleware-req-uri set to the rewritten URL path.
   */
  for (const url of rewriteUrls) {
    it(`rewrite to "${url}"`, () => {
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-rewrite": url },
      });

      expect(detectResponseType(response)).toBe("rewrite");

      const result = translateRewrite(response);
      const parsed = new URL(url, "http://localhost");
      const expectedPath = parsed.pathname + parsed.search;

      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );
      expect(result.headers.get("x-amplify-middleware-req-uri")).toBe(
        expectedPath,
      );
      expect(result.status).toBe(200);
    });
  }
});

describe("Header and cookie operations are correctly encoded with globally sequential sequence numbers", () => {
  /**
   *
   * For any combination of request header additions, request header removals,
   * response header additions, response header removals, and cookie modifications,
   * the Middleware_Adapter_Wrapper SHALL encode each operation with a globally
   * sequential sequence number starting at 0 with no gaps or duplicates.
   */
  interface HeaderOpTestCase {
    name: string;
    reqAdds: [string, string][];
    reqRemoves: string[];
    resAdds: [string, string][];
    cookies: string[];
  }

  const headerOpCases: HeaderOpTestCase[] = [
    {
      name: "single request header add",
      reqAdds: [["x-custom", "value1"]],
      reqRemoves: [],
      resAdds: [],
      cookies: [],
    },
    {
      name: "single request header remove",
      reqAdds: [],
      reqRemoves: ["x-removed"],
      resAdds: [],
      cookies: [],
    },
    {
      name: "single response header add",
      reqAdds: [],
      reqRemoves: [],
      resAdds: [["x-res-custom", "resval"]],
      cookies: [],
    },
    {
      name: "single cookie",
      reqAdds: [],
      reqRemoves: [],
      resAdds: [],
      cookies: ["session=abc; Path=/"],
    },
    {
      name: "req add + res add + cookie",
      reqAdds: [["x-user-id", "user-123"]],
      reqRemoves: [],
      resAdds: [["x-trace", "trace-456"]],
      cookies: ["token=xyz; Path=/"],
    },
    {
      name: "req add + req remove + res add + cookie",
      reqAdds: [["x-new", "new-val"]],
      reqRemoves: ["x-old"],
      resAdds: [["x-response", "resp-val"]],
      cookies: ["pref=dark; Path=/"],
    },
    {
      name: "multiple req adds + multiple cookies",
      reqAdds: [
        ["x-a", "1"],
        ["x-b", "2"],
      ],
      reqRemoves: [],
      resAdds: [],
      cookies: ["c1=v1; Path=/", "c2=v2; Path=/"],
    },
    {
      name: "all operation types combined",
      reqAdds: [["x-added", "added-val"]],
      reqRemoves: ["x-removed"],
      resAdds: [["x-res-added", "res-val"]],
      cookies: ["session=abc; Path=/", "lang=en; Path=/"],
    },
    {
      name: "multiple req removes",
      reqAdds: [],
      reqRemoves: ["x-drop-a", "x-drop-b", "x-drop-c"],
      resAdds: [],
      cookies: [],
    },
    {
      name: "cookie deletion with past expiration",
      reqAdds: [],
      reqRemoves: [],
      resAdds: [],
      cookies: ["session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT"],
    },
  ];

  for (const tc of headerOpCases) {
    it(`[${tc.name}] — sequence numbers are globally sequential with no gaps`, () => {
      const headers = new Headers();
      headers.set("x-middleware-next", "1");

      const overrideNames: string[] = [];
      for (const [key, value] of tc.reqAdds) {
        overrideNames.push(key);
        headers.set(`x-middleware-request-${key}`, value);
      }
      for (const key of tc.reqRemoves) {
        overrideNames.push(key);
      }
      if (overrideNames.length > 0) {
        headers.set("x-middleware-override-headers", overrideNames.join(","));
      }

      for (const [key, value] of tc.resAdds) {
        headers.set(key, value);
      }

      for (const cookie of tc.cookies) {
        headers.append("set-cookie", cookie);
      }

      const response = new Response(null, { status: 200, headers });
      // A removal is only emitted for a header the incoming request carried.
      const requestHeaders = new Headers(
        tc.reqRemoves.map((key) => [key, "present"] as [string, string]),
      );
      const result = translateNext(response, requestHeaders);

      // A request- or response-header set is encoded as remove then append: two ops.
      const totalOps =
        tc.reqAdds.length * 2 +
        tc.reqRemoves.length +
        tc.resAdds.length * 2 +
        tc.cookies.length;

      if (totalOps === 0) {
        expect(result.headers.get("x-amplify-middleware-result")).toBe(
          "unmodifiedRequest",
        );
        return;
      }

      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );

      const opHeaders = [...result.headers.entries()].filter(([key]) =>
        /x-amplify-middleware-(req|res)-\d+-header-/.test(key),
      );

      const seqNumbers = opHeaders
        .map(([key]) => {
          const match = key.match(/-(\d+)-header-/);
          return match ? parseInt(match[1], 10) : -1;
        })
        .sort((a, b) => a - b);

      expect(seqNumbers).toHaveLength(totalOps);
      for (let i = 0; i < seqNumbers.length; i++) {
        expect(seqNumbers[i]).toBe(i);
      }

      const uniqueSeqs = new Set(seqNumbers);
      expect(uniqueSeqs.size).toBe(seqNumbers.length);

      for (const cookie of tc.cookies) {
        const cookieOp = opHeaders.find(
          ([key, val]) => key.includes("append-set-cookie") && val === cookie,
        );
        expect(cookieOp).toBeDefined();
      }
    });
  }
});

describe("Unmodified pass-through produces clean unmodifiedRequest", () => {
  /**
   *
   * For any request where the Next.js middleware returns NextResponse.next()
   * without any header, cookie, or URL modifications, the Middleware_Adapter_Wrapper
   * SHALL produce a response with x-amplify-middleware-result set to unmodifiedRequest
   * and no x-amplify-middleware-*-header-* operation headers present.
   */
  const unmodifiedResponses = [
    {
      name: "basic x-middleware-next only",
      headers: { "x-middleware-next": "1" },
    },
    {
      name: "x-middleware-next with x-middleware-override-headers empty",
      headers: {
        "x-middleware-next": "1",
        "x-middleware-override-headers": "",
      },
    },
  ];

  for (const { name, headers } of unmodifiedResponses) {
    it(`[${name}] — result is unmodifiedRequest with no operation headers`, () => {
      const response = new Response(null, { status: 200, headers });
      const result = translateNext(response);

      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "unmodifiedRequest",
      );

      const opHeaders = [...result.headers.entries()].filter(([key]) =>
        /x-amplify-middleware-(req|res)-\d+-header-/.test(key),
      );
      expect(opHeaders).toHaveLength(0);
    });
  }

  for (const url of requestUrls) {
    it(`handler returns unmodifiedRequest for passthrough at "${url}"`, async () => {
      mockMiddleware.mockResolvedValue(
        new Response(null, {
          status: 200,
          headers: { "x-middleware-next": "1" },
        }),
      );

      const request = new Request(url, { headers: { Accept: "text/html" } });
      const response = await handler(request);

      expect(response.headers.get("x-amplify-middleware-result")).toBe(
        "unmodifiedRequest",
      );

      const opHeaders = [...response.headers.entries()].filter(([key]) =>
        /x-amplify-middleware-(req|res)-\d+-header-/.test(key),
      );
      expect(opHeaders).toHaveLength(0);
    });
  }
});

describe("Request construction preserves URL and all headers", () => {
  /**
   *
   * For any incoming HTTP request with any URL and any set of headers, the
   * Middleware_Adapter_Wrapper SHALL construct a Request object where the URL
   * matches the original request URL and all incoming headers are preserved.
   */
  beforeEach(() => {
    mockMiddleware.mockReset();
  });

  for (const url of requestUrls) {
    for (const headerSet of requestHeaderSets) {
      const headerDesc = Object.keys(headerSet).join(",");
      it(`url="${url}", headers=[${headerDesc}]`, async () => {
        let capturedRequest: Request | undefined;
        mockMiddleware.mockImplementation((req: Request) => {
          capturedRequest = req;
          return new Response(null, {
            status: 200,
            headers: { "x-middleware-next": "1" },
          });
        });

        const request = new Request(url, { headers: headerSet });
        await handler(request);

        expect(capturedRequest).toBeDefined();
        expect(capturedRequest!.url).toBe(url);

        for (const [key, value] of Object.entries(headerSet)) {
          expect(capturedRequest!.headers.get(key)).toBe(value);
        }
      });
    }
  }
});

describe("Middleware errors produce earlyResponse with 500 status", () => {
  /**
   *
   * For any middleware that throws a synchronous exception or returns a rejected
   * Promise (with any error type or message), the Middleware_Adapter_Wrapper SHALL
   * return a response with x-amplify-middleware-result set to earlyResponse and
   * HTTP status code 500, without propagating the exception.
   */
  beforeEach(() => {
    mockMiddleware.mockReset();
  });

  for (const { name, create } of errorTypes) {
    it(`sync throw: ${name} — returns 500 earlyResponse`, async () => {
      const error = create();
      mockMiddleware.mockImplementation(() => {
        throw error;
      });

      const request = new Request("https://example.com/page");
      const response = await handler(request);

      expect(response.status).toBe(500);
      expect(response.headers.get("x-amplify-middleware-result")).toBe(
        "earlyResponse",
      );
      expect(response).toBeInstanceOf(Response);
    });

    it(`rejected promise: ${name} — returns 500 earlyResponse`, async () => {
      const error = create();
      mockMiddleware.mockRejectedValue(error);

      const request = new Request("https://example.com/page");
      const response = await handler(request);

      expect(response.status).toBe(500);
      expect(response.headers.get("x-amplify-middleware-result")).toBe(
        "earlyResponse",
      );
      expect(response).toBeInstanceOf(Response);
    });
  }
});

describe("Plain Response produces earlyResponse with original status and headers", () => {
  /**
   *
   * For any plain Response object (non-NextResponse) returned by middleware with
   * any status code and any set of headers, the Middleware_Adapter_Wrapper SHALL
   * treat it as an early response with x-amplify-middleware-result set to earlyResponse,
   * preserving the original status code and headers.
   */
  beforeEach(() => {
    mockMiddleware.mockReset();
  });

  for (const status of plainResponseStatusCodes) {
    for (const headerSet of plainResponseHeaderSets) {
      const headerDesc = Object.keys(headerSet).join(",") || "none";
      it(`status=${status}, headers=[${headerDesc}]`, async () => {
        const body = status === 204 || status === 304 ? null : "body content";
        mockMiddleware.mockResolvedValue(
          new Response(body, { status, headers: headerSet }),
        );

        const request = new Request("https://example.com/page");
        const response = await handler(request);

        expect(response.headers.get("x-amplify-middleware-result")).toBe(
          "earlyResponse",
        );
        expect(response.status).toBe(status);

        for (const [key, value] of Object.entries(headerSet)) {
          expect(response.headers.get(key)).toBe(value);
        }
      });
    }
  }
});
