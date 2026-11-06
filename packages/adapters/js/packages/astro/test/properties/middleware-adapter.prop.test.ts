import { describe, it, expect } from "vitest";
import {
  detectResponseType,
  translateRedirect,
  translateRewrite,
  translateNext,
} from "../../src/runtime/middleware-adapter";

/**
 * Middleware adapter response translation
 *
 * For any Fetch API Response from Astro middleware, the adapter produces
 * the correct Amplify protocol headers based on the response type:
 * - Redirect (Location + 3xx) → earlyResponse with Location preserved
 * - Rewrite (x-middleware-rewrite) → modifiedRequest with x-amplify-middleware-req-uri
 * - Next unmodified (x-middleware-next: 1) → unmodifiedRequest
 * - Next modified (x-middleware-next: 1 + override headers) → modifiedRequest with header ops
 * - Early response (default) → earlyResponse
 */

// --- Representative test cases ---

const redirectCases = [
  { status: 301, path: "/permanent" },
  { status: 302, path: "/found" },
  { status: 307, path: "/temp-redirect" },
  { status: 308, path: "/perm-redirect" },
  { status: 301, path: "/a" },
  { status: 302, path: "/deep/nested/path" },
];

const rewriteCases = [
  { path: "/api/data", query: undefined, expectedUri: "/api/data" },
  { path: "/rewritten", query: "?q=1", expectedUri: "/rewritten?q=1" },
  {
    path: "/proxy",
    query: "?key=val&foo=bar",
    expectedUri: "/proxy?key=val&foo=bar",
  },
  { path: "/a", query: undefined, expectedUri: "/a" },
  { path: "/deep/path", query: "?x=1", expectedUri: "/deep/path?x=1" },
];

const nextModifiedCases = [
  { headerName: "x-custom-auth", headerValue: "Bearer token123" },
  { headerName: "x-custom-abc", headerValue: "xyz" },
  { headerName: "x-custom-e", headerValue: "12" },
  { headerName: "x-custom-abcde", headerValue: "x1y2z" },
];

const earlyResponseStatuses = [200, 400, 401, 403, 404, 500, 503];

// --- Property Tests ---

describe("Middleware adapter response translation", () => {
  it("detectResponseType returns the correct type for any middleware response", () => {
    // Redirects
    for (const { status, path } of redirectCases) {
      const response = new Response(null, {
        status,
        headers: { Location: path },
      });
      expect(detectResponseType(response)).toBe("redirect");
    }
    // Rewrites
    for (const { path, query } of rewriteCases) {
      const fullUrl = `http://localhost${path}${query ?? ""}`;
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-rewrite": fullUrl },
      });
      expect(detectResponseType(response)).toBe("rewrite");
    }
    // Next unmodified
    const nextUnmodified = new Response(null, {
      status: 200,
      headers: { "x-middleware-next": "1" },
    });
    expect(detectResponseType(nextUnmodified)).toBe("next");
    // Next modified
    for (const { headerName } of nextModifiedCases) {
      const response = new Response(null, {
        status: 200,
        headers: {
          "x-middleware-next": "1",
          "x-middleware-override-headers": headerName,
          [`x-middleware-request-${headerName}`]: "value",
        },
      });
      expect(detectResponseType(response)).toBe("next");
    }
    // Early responses
    for (const status of earlyResponseStatuses) {
      const response = new Response(null, { status });
      expect(detectResponseType(response)).toBe("earlyResponse");
    }
  });

  it("redirect responses produce earlyResponse with Location preserved and status intact", () => {
    for (const { status, path } of redirectCases) {
      const response = new Response(null, {
        status,
        headers: { Location: path },
      });
      const result = translateRedirect(response);
      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "earlyResponse",
      );
      expect(result.headers.get("Location")).toBe(path);
      expect(result.status).toBe(status);
    }
  });

  it("rewrite responses produce modifiedRequest with correct x-amplify-middleware-req-uri", () => {
    for (const { path, query, expectedUri } of rewriteCases) {
      const fullUrl = `http://localhost${path}${query ?? ""}`;
      const response = new Response(null, {
        status: 200,
        headers: { "x-middleware-rewrite": fullUrl },
      });
      const result = translateRewrite(response);
      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );
      expect(result.headers.get("x-amplify-middleware-req-uri")).toBe(
        expectedUri,
      );
    }
  });

  it("next unmodified responses produce unmodifiedRequest", () => {
    const response = new Response(null, {
      status: 200,
      headers: { "x-middleware-next": "1" },
    });
    const result = translateNext(response);
    expect(result.headers.get("x-amplify-middleware-result")).toBe(
      "unmodifiedRequest",
    );
  });

  it("next modified responses produce modifiedRequest with header operation headers", () => {
    for (const { headerName, headerValue } of nextModifiedCases) {
      const response = new Response(null, {
        status: 200,
        headers: {
          "x-middleware-next": "1",
          "x-middleware-override-headers": headerName,
          [`x-middleware-request-${headerName}`]: headerValue,
        },
      });
      const result = translateNext(response);
      expect(result.headers.get("x-amplify-middleware-result")).toBe(
        "modifiedRequest",
      );

      let hasHeaderOp = false;
      result.headers.forEach((_value, key) => {
        if (
          key.includes("-header-append-") ||
          key.includes("-header-remove-")
        ) {
          hasHeaderOp = true;
        }
      });
      expect(hasHeaderOp).toBe(true);
    }
  });

  it("early responses are detected as earlyResponse", () => {
    for (const status of earlyResponseStatuses) {
      const response = new Response(null, { status });
      const detected = detectResponseType(response);
      expect(detected).toBe("earlyResponse");
    }
  });
});
