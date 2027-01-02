import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import {
  concretePathFromMatch,
  installIsrFallback,
  buildIsrFallbackInstaller,
  ISR_FALLBACK_HEADER,
  ISR_FALLBACK_HEADER_KEY,
  ISR_FALLBACK_STORAGE_KEY,
  ISR_FALLBACK_GLOBAL,
  NEXT_REQUEST_META_KEY,
} from "../src/runtime/isr-fallback.js";

const REQUEST_META = Symbol.for(NEXT_REQUEST_META_KEY);

describe("concretePathFromMatch", () => {
  it("returns a static route pathname unchanged", () => {
    expect(concretePathFromMatch({ pathname: "/demo" }, {})).toBe("/demo");
    expect(concretePathFromMatch({ pathname: "/" }, undefined)).toBe("/");
  });

  it("fills single, catch-all and optional catch-all segments", () => {
    expect(
      concretePathFromMatch({ pathname: "/blog/[slug]" }, { slug: "a" }),
    ).toBe("/blog/a");
    expect(
      concretePathFromMatch(
        { pathname: "/docs/[...parts]" },
        { parts: ["x", "y"] },
      ),
    ).toBe("/docs/x/y");
    expect(concretePathFromMatch({ pathname: "/shop/[[...rest]]" }, {})).toBe(
      "/shop",
    );
  });

  it("returns undefined when a required param is missing", () => {
    expect(
      concretePathFromMatch({ pathname: "/blog/[slug]" }, {}),
    ).toBeUndefined();
    expect(
      concretePathFromMatch({ pathname: "/docs/[...parts]" }, { parts: [] }),
    ).toBeUndefined();
    expect(concretePathFromMatch(undefined, {})).toBeUndefined();
  });
});

type Outcome =
  | "fail"
  | "ok"
  | "fail-streamed"
  | "throw"
  | "fallback-set"
  | "fallback-inline"
  | "fallback-flat"
  | "fallback-nested"
  | "long-lived"
  | "fail-missed"
  | "fail-bare-writehead";

interface Attempt {
  fallback: boolean | undefined;
  url: string | undefined;
  hadMeta: boolean;
  extraHeader: string | undefined;
}

/**
 * A request listener that behaves like Next's for the parts the wrapper
 * relies on: it records request metadata with the matched route, mutates the
 * request, and answers from a scripted outcome per attempt.
 */
function nextLikeListener(
  storage: AsyncLocalStorage<{ fallback: boolean }>,
  outcomes: Array<Outcome>,
  attempts: Attempt[],
  match: { kind: string; pathname: string; params?: Record<string, string> },
) {
  return function listener(req: any, res: any) {
    const store = storage.getStore();
    attempts.push({
      fallback: store ? store.fallback : undefined,
      url: req.url,
      hadMeta: req[REQUEST_META] !== undefined,
      extraHeader: req.headers["x-added-by-next"],
    });
    req[REQUEST_META] = {
      match: { definition: { kind: match.kind, pathname: match.pathname } },
      params: match.params,
    };
    req.url = "/rewritten-by-next";
    req.headers["x-added-by-next"] = "1";
    const outcome =
      outcomes[Math.min(attempts.length - 1, outcomes.length - 1)];
    if (outcome === "throw") {
      throw new Error("listener blew up");
    }
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        if (outcome === "fail") {
          res.statusCode = 500;
          res.setHeader("cache-control", "private, no-store");
          res.setHeader("x-first-attempt", "1");
          res.setHeader("content-length", "12");
          res.setHeader("date", "Thu, 01 Jan 1970 00:00:00 GMT");
          res.end("render error");
        } else if (outcome === "fail-missed") {
          if (store) (store as any).fallbackMissed = true;
          res.statusCode = 500;
          res.end("render error");
        } else if (outcome === "fail-bare-writehead") {
          res.statusCode = 500;
          res.writeHead();
          res.end("render error");
        } else if (outcome === "fallback-flat") {
          res.writeHead(200, [
            ISR_FALLBACK_HEADER.toUpperCase(),
            "build",
            "Cache-Control",
            "s-maxage=600",
          ]);
          res.end("fallback page");
        } else if (outcome === "fallback-nested") {
          res.writeHead(200, [
            [ISR_FALLBACK_HEADER, "build"],
            ["cache-control", "s-maxage=600, stale-while-revalidate=5"],
          ]);
          res.end("fallback page");
        } else if (outcome === "fallback-set") {
          res.setHeader(ISR_FALLBACK_HEADER, "build");
          res.setHeader(
            "cache-control",
            "s-maxage=31536000, stale-while-revalidate=60",
          );
          res.end("fallback page");
        } else if (outcome === "fallback-inline") {
          res.writeHead(200, {
            [ISR_FALLBACK_HEADER.toUpperCase()]: "last-good",
            "Cache-Control": "s-maxage=60",
          });
          res.end("fallback page");
        } else if (outcome === "long-lived") {
          res.setHeader("cache-control", "s-maxage=3600");
          res.end("fresh page");
        } else if (outcome === "fail-streamed") {
          res.writeHead(503, { "x-first-attempt": "1" });
          res.write("part 1");
          res.end("part 2");
        } else {
          res.setHeader("content-type", "text/html");
          res.end(store && store.fallback ? "fallback page" : "fresh page");
        }
        resolve();
      }, 1);
    });
  };
}

interface Harness {
  url: string;
  attempts: Attempt[];
  failed: string[];
  close(): Promise<void>;
}

const open: Harness[] = [];

afterEach(async () => {
  while (open.length > 0) await open.pop()!.close();
});

async function startHarness(options: {
  outcomes: Array<Outcome>;
  fallbackPaths?: string[];
  match?: { kind: string; pathname: string; params?: Record<string, string> };
}): Promise<Harness> {
  const httpLike = { createServer: http.createServer };
  const globalObject: Record<string, any> = {};
  const installed = installIsrFallback(
    httpLike,
    AsyncLocalStorage,
    globalObject,
    concretePathFromMatch,
    ISR_FALLBACK_HEADER,
  );
  expect(installed).toBe(true);
  const fallbackPaths = new Set(options.fallbackPaths ?? ["/demo"]);
  const failed: string[] = [];
  globalObject[ISR_FALLBACK_GLOBAL] = {
    canFallback: (kind: string, pathname: string) =>
      kind === "APP_PAGE" && fallbackPaths.has(pathname),
    markFailed: (_kind: string, pathname: string) => failed.push(pathname),
  };
  const attempts: Attempt[] = [];
  const server: http.Server = httpLike.createServer(
    nextLikeListener(
      globalObject[ISR_FALLBACK_STORAGE_KEY],
      options.outcomes,
      attempts,
      options.match ?? { kind: "APP_PAGE", pathname: "/demo" },
    ),
  );
  // The patch is one-shot: the next createServer is the original again.
  expect(httpLike.createServer).toBe(http.createServer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const harness: Harness = {
    url: `http://127.0.0.1:${port}`,
    attempts,
    failed,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  open.push(harness);
  return harness;
}

async function request(
  url: string,
  method = "GET",
  headers: http.OutgoingHttpHeaders = {},
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("installIsrFallback", () => {
  it("re-runs a 5xx for a page with a fallback under the fallback flag", async () => {
    const h = await startHarness({ outcomes: ["fail", "ok"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(200);
    expect(res.body).toBe("fallback page");
    expect(res.headers["x-first-attempt"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBeUndefined();
    expect(h.attempts.map((a) => a.fallback)).toEqual([false, true]);
    expect(h.failed).toEqual(["/demo"]);
  });

  it("restores the request Next mutated before re-running it", async () => {
    const h = await startHarness({ outcomes: ["fail", "ok"] });
    await request(`${h.url}/demo?x=1`);
    expect(h.attempts[1]).toEqual({
      fallback: true,
      url: "/demo?x=1",
      hadMeta: false,
      extraHeader: undefined,
    });
  });

  it("discards a streamed 5xx body and re-runs", async () => {
    const h = await startHarness({ outcomes: ["fail-streamed", "ok"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(200);
    expect(res.body).toBe("fallback page");
  });

  it("passes a successful render through untouched, once", async () => {
    const h = await startHarness({ outcomes: ["ok"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(200);
    expect(res.body).toBe("fresh page");
    expect(h.attempts).toHaveLength(1);
  });

  it("passes a 5xx through when the page has no fallback", async () => {
    const h = await startHarness({
      outcomes: ["fail", "ok"],
      match: { kind: "APP_PAGE", pathname: "/dynamic" },
    });
    const res = await request(`${h.url}/dynamic`);
    expect(res.status).toBe(500);
    expect(res.body).toBe("render error");
    expect(h.attempts).toHaveLength(1);
    expect(h.failed).toEqual([]);
  });

  it("checks the concrete path of a dynamic route", async () => {
    const h = await startHarness({
      outcomes: ["fail", "ok"],
      fallbackPaths: ["/blog/a"],
      match: {
        kind: "APP_PAGE",
        pathname: "/blog/[slug]",
        params: { slug: "b" },
      },
    });
    const res = await request(`${h.url}/blog/b`);
    expect(res.status).toBe(500);
    expect(h.attempts).toHaveLength(1);
  });

  it("does not wrap non-GET/HEAD requests", async () => {
    const h = await startHarness({ outcomes: ["fail", "ok"] });
    const res = await request(`${h.url}/demo`, "POST");
    expect(res.status).toBe(500);
    expect(h.attempts).toEqual([
      expect.objectContaining({ fallback: undefined }),
    ]);
  });

  it("re-runs HEAD requests", async () => {
    const h = await startHarness({ outcomes: ["fail", "ok"] });
    const res = await request(`${h.url}/demo`, "HEAD");
    expect(res.status).toBe(200);
    expect(h.attempts.map((a) => a.fallback)).toEqual([false, true]);
  });

  it("gives up after a bounded number of retries and sends the last 5xx", async () => {
    const h = await startHarness({ outcomes: ["fail"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(500);
    expect(res.body).toBe("render error");
    expect(h.attempts.map((a) => a.fallback)).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });

  it("answers 500 instead of hanging when the re-run throws", async () => {
    const h = await startHarness({ outcomes: ["fail", "throw"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(500);
    expect(res.headers["x-first-attempt"]).toBeUndefined();
  });

  it("caps s-maxage at 30 seconds on a fallback response set with setHeader", async () => {
    const h = await startHarness({ outcomes: ["fallback-set"] });
    const res = await request(`${h.url}/demo`);
    expect(res.headers["cache-control"]).toBe(
      "s-maxage=30, stale-while-revalidate=60",
    );
  });

  it("caps s-maxage on a fallback response whose headers go to writeHead", async () => {
    const h = await startHarness({ outcomes: ["fallback-inline"] });
    const res = await request(`${h.url}/demo`);
    expect(res.headers["cache-control"]).toBe("s-maxage=30");
    expect(res.headers[ISR_FALLBACK_HEADER]).toBe("last-good");
  });

  it("caps the re-run's fallback response too", async () => {
    const h = await startHarness({ outcomes: ["fail", "fallback-set"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe(
      "s-maxage=30, stale-while-revalidate=60",
    );
  });

  it("leaves the lifetime of a normal response alone", async () => {
    const h = await startHarness({ outcomes: ["long-lived"] });
    const res = await request(`${h.url}/demo`);
    expect(res.headers["cache-control"]).toBe("s-maxage=3600");
  });

  it("keeps Node's own Date and Content-Length handling on the re-run", async () => {
    const h = await startHarness({ outcomes: ["fail", "ok"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(200);
    expect(res.headers["date"]).toBeDefined();
    expect(res.headers["date"]).not.toBe("Thu, 01 Jan 1970 00:00:00 GMT");
    expect(res.headers["content-length"]).toBe(String("fallback page".length));
    expect(res.headers["transfer-encoding"]).toBeUndefined();
  });

  it("re-runs a 5xx sent by writeHead() with no status argument", async () => {
    const h = await startHarness({ outcomes: ["fail-bare-writehead", "ok"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(200);
    expect(h.attempts).toHaveLength(2);
  });

  it("stops re-running once the cache handler found no fallback", async () => {
    const h = await startHarness({ outcomes: ["fail", "fail-missed", "ok"] });
    const res = await request(`${h.url}/demo`);
    expect(res.status).toBe(500);
    expect(h.attempts.map((a) => a.fallback)).toEqual([false, true]);
  });

  it("does not re-run draft mode or on-demand revalidation requests", async () => {
    const h = await startHarness({ outcomes: ["fail"] });
    const draft = await request(`${h.url}/demo`, "GET", {
      cookie: "a=1; __prerender_bypass=abc",
    });
    expect(draft.status).toBe(500);
    const revalidate = await request(`${h.url}/demo`, "GET", {
      "x-prerender-revalidate": "token",
    });
    expect(revalidate.status).toBe(500);
    expect(h.attempts).toHaveLength(2);
    expect(h.failed).toEqual([]);
  });

  it("caps s-maxage when the headers go to writeHead as a flat array", async () => {
    const h = await startHarness({ outcomes: ["fallback-flat"] });
    const res = await request(`${h.url}/demo`);
    expect(res.headers["cache-control"]).toBe("s-maxage=30");
  });

  it("caps s-maxage when the headers go to writeHead as name/value pairs", async () => {
    const h = await startHarness({ outcomes: ["fallback-nested"] });
    const res = await request(`${h.url}/demo`);
    expect(res.headers["cache-control"]).toBe(
      "s-maxage=30, stale-while-revalidate=5",
    );
  });

  it("installs once per global object", () => {
    const globalObject: Record<string, any> = {};
    const httpLike = { createServer: http.createServer };
    expect(
      installIsrFallback(
        httpLike,
        AsyncLocalStorage,
        globalObject,
        concretePathFromMatch,
        ISR_FALLBACK_HEADER,
      ),
    ).toBe(true);
    expect(
      installIsrFallback(
        httpLike,
        AsyncLocalStorage,
        globalObject,
        concretePathFromMatch,
        ISR_FALLBACK_HEADER,
      ),
    ).toBe(false);
  });

  it("reuses a storage the cache handler created first", () => {
    const existing = new AsyncLocalStorage();
    const globalObject: Record<string, any> = {
      [ISR_FALLBACK_STORAGE_KEY]: existing,
    };
    installIsrFallback(
      { createServer: http.createServer },
      AsyncLocalStorage,
      globalObject,
      concretePathFromMatch,
      ISR_FALLBACK_HEADER,
    );
    expect(globalObject[ISR_FALLBACK_STORAGE_KEY]).toBe(existing);
  });
});

describe("buildIsrFallbackInstaller", () => {
  it("starts with `;` and self-disables when installation throws", () => {
    const source = buildIsrFallbackInstaller();
    expect(source.startsWith(";(function")).toBe(true);
    const warnings: unknown[] = [];
    const run = new Function("require", "globalThis", "console", source);
    expect(() =>
      run(
        () => {
          throw new Error("no http");
        },
        {},
        { warn: (...args: unknown[]) => warnings.push(args) },
      ),
    ).not.toThrow();
    expect(String((warnings[0] as unknown[])[0])).toContain(
      "[amplify-isr-fallback] install failed",
    );
  });
});

describe("isr-fallback drift guard", () => {
  const cjs = fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "runtime",
      "amplify-cache-handler.cjs",
    ),
    "utf-8",
  );
  const wrapper = installIsrFallback.toString();

  it("shares the header key and globals with the cache handler", () => {
    expect(cjs).toContain(
      `const ISR_FALLBACK_HEADER_KEY = ${JSON.stringify(ISR_FALLBACK_HEADER_KEY)};`,
    );
    expect(wrapper).toContain(ISR_FALLBACK_HEADER_KEY);
    expect(cjs).toContain(
      `const ISR_FALLBACK_STORAGE_KEY = ${JSON.stringify(ISR_FALLBACK_STORAGE_KEY)};`,
    );
    expect(cjs).toContain(
      `const ISR_FALLBACK_GLOBAL = ${JSON.stringify(ISR_FALLBACK_GLOBAL)};`,
    );
  });

  it("names the fallback header outside the platform's reserved prefixes", () => {
    expect(ISR_FALLBACK_HEADER).toBe(ISR_FALLBACK_HEADER.toLowerCase());
    expect(ISR_FALLBACK_HEADER.startsWith("x-amplify-")).toBe(false);
  });

  it("caps the edge lifetime at the cache handler's maximum", () => {
    expect(cjs).toContain("const FALLBACK_MAX_REVALIDATE_SECONDS = 30;");
    expect(wrapper).toContain("MAX_FALLBACK_SECONDS = 30");
  });

  it("writes the header name in one place: the installer passes it in", () => {
    const name = JSON.stringify(ISR_FALLBACK_HEADER);
    expect(cjs).not.toContain(name);
    expect(wrapper).not.toContain(name);
    expect(buildIsrFallbackInstaller()).toContain(name);
  });

  it("publishes the header name for the cache handler on install", () => {
    const globalObject: Record<string, any> = {};
    installIsrFallback(
      { createServer: http.createServer },
      AsyncLocalStorage,
      globalObject,
      concretePathFromMatch,
      ISR_FALLBACK_HEADER,
    );
    expect(globalObject[ISR_FALLBACK_HEADER_KEY]).toBe(ISR_FALLBACK_HEADER);
  });

  it("uses the same literals inside the serialized wrapper", () => {
    expect(wrapper).toContain(JSON.stringify(ISR_FALLBACK_STORAGE_KEY));
    expect(wrapper).toContain(JSON.stringify(ISR_FALLBACK_GLOBAL));
    expect(wrapper).toContain(JSON.stringify(NEXT_REQUEST_META_KEY));
  });
});
