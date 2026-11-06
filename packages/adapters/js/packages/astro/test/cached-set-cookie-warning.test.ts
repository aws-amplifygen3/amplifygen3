import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  resetCookieWarningsForTests,
  warnIfCachedResponseSetsCookie,
} from "../src/runtime/server";

/**
 * The edge cache does not store a response that sets a cookie, so a cached route
 * that also sets one renders on every request with nothing but
 * `x-amplify-cache: Miss` to show for it. The render compute says so, once per route.
 */

function response(headers: [string, string][]): Response {
  const h = new Headers();
  for (const [key, value] of headers) h.append(key, value);
  return new Response("page", { headers: h });
}

const CACHED = "s-maxage=30, stale-while-revalidate=60";

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetCookieWarningsForTests();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

describe("warnIfCachedResponseSetsCookie", () => {
  it("warns when a cacheable response sets a cookie, naming the route", () => {
    warnIfCachedResponseSetsCookie(
      response([
        ["cache-control", CACHED],
        ["set-cookie", "mw=seen; Path=/"],
      ]),
      "/top",
    );

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain("/top");
    expect(message).toContain(CACHED);
    expect(message).toContain("does not store responses that set cookies");
  });

  it("warns once per route, however often it is requested", () => {
    const cached = () =>
      response([
        ["cache-control", CACHED],
        ["set-cookie", "a=1"],
      ]);

    warnIfCachedResponseSetsCookie(cached(), "/posts/[slug]");
    warnIfCachedResponseSetsCookie(cached(), "/posts/[slug]");
    warnIfCachedResponseSetsCookie(cached(), "/top");

    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("stops recording routes past the cap", () => {
    for (let i = 0; i < 150; i++) {
      warnIfCachedResponseSetsCookie(
        response([
          ["cache-control", CACHED],
          ["set-cookie", "a=1"],
        ]),
        `/unmatched-${i}`,
      );
    }

    expect(warn).toHaveBeenCalledTimes(100);
  });

  it.each([
    ["no Cache-Control", []],
    ["max-age only", [["cache-control", "max-age=60"]]],
    ["s-maxage=0", [["cache-control", "s-maxage=0"]]],
    ["private", [["cache-control", "private, s-maxage=30"]]],
    ["no-store", [["cache-control", "s-maxage=30, no-store"]]],
  ] as [string, [string, string][]][])(
    "stays quiet for a response the edge cache would not store anyway (%s)",
    (_label, headers) => {
      warnIfCachedResponseSetsCookie(
        response([...headers, ["set-cookie", "a=1"]]),
        "/r",
      );

      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("stays quiet for a cacheable response that sets no cookie", () => {
    warnIfCachedResponseSetsCookie(response([["cache-control", CACHED]]), "/r");

    expect(warn).not.toHaveBeenCalled();
  });

  it("reads directives case-insensitively", () => {
    warnIfCachedResponseSetsCookie(
      response([
        ["cache-control", "S-MaxAge=30"],
        ["set-cookie", "a=1"],
      ]),
      "/r",
    );

    expect(warn).toHaveBeenCalledTimes(1);
  });
});
