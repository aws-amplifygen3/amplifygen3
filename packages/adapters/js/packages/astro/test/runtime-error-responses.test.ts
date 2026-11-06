import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";

/**
 * The error pages are cached at module scope — read once per process, which is
 * what a warm Lambda wants — so each test imports the module fresh rather than
 * inheriting the previous test's cached page.
 */
async function freshRuntime() {
  vi.resetModules();
  return await import("../src/runtime/server");
}

/**
 * What the runtime answers when a request fails.
 *
 * A PAGE gets the app's branded error page; an ENDPOINT must not, because its
 * contract is JSON/XML and an HTML body breaks clients and monitors that parse the
 * response. The page itself is only reachable as a FILE — Astro strips the page
 * function for prerendered routes in the SSR bundle — so these are read from the
 * compute bundle root, which is `LAMBDA_TASK_ROOT` in Lambda and `cwd()` locally.
 */
let bundleRoot: string;
let originalCwd: string;
let originalTaskRoot: string | undefined;

beforeEach(async () => {
  bundleRoot = await fs.mkdtemp(path.join(os.tmpdir(), "astro-runtime-"));
  originalCwd = process.cwd();
  originalTaskRoot = process.env.LAMBDA_TASK_ROOT;
  process.env.LAMBDA_TASK_ROOT = bundleRoot;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  if (originalTaskRoot === undefined) delete process.env.LAMBDA_TASK_ROOT;
  else process.env.LAMBDA_TASK_ROOT = originalTaskRoot;
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  await fs.remove(bundleRoot);
});

describe("error responses by route type", () => {
  it("serves the branded 500 page for a page route", async () => {
    await fs.writeFile(
      path.join(bundleRoot, "500.html"),
      "<h1>BRANDED-500</h1>",
    );

    const response = await (
      await freshRuntime()
    ).renderServerError(new Error("boom"), "page");

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("BRANDED-500");
  });

  it("serves a plain 500 for an endpoint route, never the HTML page", async () => {
    // An endpoint contract is JSON/XML; an HTML body breaks clients and monitors
    // that parse the response.
    await fs.writeFile(
      path.join(bundleRoot, "500.html"),
      "<h1>BRANDED-500</h1>",
    );

    const response = await (
      await freshRuntime()
    ).renderServerError(new Error("boom"), "endpoint");

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).not.toContain("text/html");
    expect(await response.text()).not.toContain("BRANDED-500");
  });

  it("logs the error rather than swallowing it", async () => {
    const spy = vi.spyOn(console, "error");

    await (await freshRuntime()).renderServerError(new Error("boom"), "page");

    expect(spy).toHaveBeenCalled();
  });
});

/**
 * A request that matched NO route names no route type, so the contract cannot come
 * from the route — it comes from `Accept`, exactly as it does for the 404 beside it.
 *
 * This is the failure an unmatched path reaches through: middleware that throws, or
 * a rewrite that fails, on `/api/missing`. Answering that with an HTML 500 while the
 * matched endpoint next to it keeps a plain body is the inconsistency being pinned.
 */
describe("error responses for a request that matched no route", () => {
  it("serves a plain 500 when the client named a non-HTML type", async () => {
    await fs.writeFile(
      path.join(bundleRoot, "500.html"),
      "<h1>BRANDED-500</h1>",
    );

    const response = await (
      await freshRuntime()
    ).renderServerError(
      new Error("middleware blew up"),
      undefined,
      new Request("https://x.test/api/missing", {
        headers: { accept: "application/json" },
      }),
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).not.toContain("text/html");
    expect(await response.text()).not.toContain("BRANDED-500");
  });

  it("serves a plain 500 to an API client whose header ends in a wildcard", async () => {
    // `application/json, text/plain, *\/*` is the axios default. Reading the trailing
    // wildcard as "HTML is fine" handed the branded page to every such client.
    await fs.writeFile(
      path.join(bundleRoot, "500.html"),
      "<h1>BRANDED-500</h1>",
    );

    const response = await (
      await freshRuntime()
    ).renderServerError(
      new Error("middleware blew up"),
      undefined,
      new Request("https://x.test/api/missing", {
        headers: { accept: "application/json, text/plain, */*" },
      }),
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal Server Error");
  });

  it("serves the branded page for a wildcard or browser request", async () => {
    // Measured on a deployment: the request our runtime answers for a miss carries
    // `Accept: *\/*`, so requiring an affirmative HTML signal would withhold the
    // page from every real page load.
    await fs.writeFile(
      path.join(bundleRoot, "500.html"),
      "<h1>BRANDED-500</h1>",
    );

    const response = await (
      await freshRuntime()
    ).renderServerError(
      new Error("middleware blew up"),
      undefined,
      new Request("https://x.test/missing", { headers: { accept: "*/*" } }),
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toContain("BRANDED-500");
  });

  it("is wired that way at every call site", async () => {
    // One handler serves both the HTTP server and the legacy exports. Every call
    // must state a route type or hand over the request — otherwise a miss silently
    // falls back to HTML.
    const source = await fs.readFile(
      new URL("../src/runtime/server.ts", import.meta.url),
      "utf-8",
    );
    const calls = [...source.matchAll(/renderServerError\(([^)]*)\)/g)]
      .map((match) => match[1].trim())
      .filter((args) => args !== "" && !args.startsWith("error: unknown"));

    // Matched and unmatched branches of the shared handler.
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      const suppliesRouteType = /routeData\.type/.test(args);
      const suppliesRequest = /undefined,\s*request/.test(args);
      expect(
        suppliesRouteType || suppliesRequest,
        `renderServerError(${args}) states neither a route type nor a request`,
      ).toBe(true);
    }
  });

  it("keeps the branded page when no request is available at all", async () => {
    // Nothing to read a preference from: the page is the more useful default, and
    // it is what this path did before the request was threaded through.
    await fs.writeFile(
      path.join(bundleRoot, "500.html"),
      "<h1>BRANDED-500</h1>",
    );

    const response = await (
      await freshRuntime()
    ).renderServerError(new Error("boom"));

    expect(response.status).toBe(500);
    expect(await response.text()).toContain("BRANDED-500");
  });
});

describe("not-found responses", () => {
  /**
   * Ordinary content negotiation, and both extremes have been wrong in production:
   *
   *   - Requiring an AFFIRMATIVE `text/html` withheld the branded page from every
   *     real page load, because the request our runtime answers is not always the
   *     browser's — an intermediary re-fetches with a bare `Accept: *\/*`.
   *   - Accepting the mere PRESENCE of `*\/*` handed a 4 KB HTML document to every
   *     API client, since `application/json, text/plain, *\/*` is the axios default.
   *
   * So a concrete type the client named beats a wildcard, quality is honoured, and a
   * tie goes to HTML.
   */
  const htmlRequests: [string, Record<string, string>][] = [
    ["explicit text/html", { accept: "text/html,application/xhtml+xml" }],
    [
      "browser navigation",
      {
        accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
      },
    ],
    ["bare wildcard (the platform's re-fetch)", { accept: "*/*" }],
    ["wildcard with a quality", { accept: "*/*;q=0.8" }],
    ["type wildcard", { accept: "text/*" }],
    ["html plus a wildcard tail", { accept: "text/html, */*; q=0.01" }],
    [
      "alternative the client barely wants",
      { accept: "application/json;q=0.1, */*" },
    ],
    ["no accept header", {}],
  ];

  const plainRequests: [string, Record<string, string>][] = [
    ["json client", { accept: "application/json" }],
    ["xml client", { accept: "application/xml" }],
    ["axios default", { accept: "application/json, text/plain, */*" }],
    [
      "image subresource",
      {
        accept: "image/avif,image/webp,image/apng,image/svg+xml,*/*;q=0.8",
      },
    ],
    ["stylesheet", { accept: "text/css,*/*;q=0.1" }],
    ["html explicitly rejected", { accept: "text/html;q=0, */*" }],
  ];

  it.each(htmlRequests)(
    "serves the app 404 page unless a concrete non-HTML type was named: %s",
    async (_label, headers) => {
      await fs.writeFile(
        path.join(bundleRoot, "404.html"),
        "<h1>BRANDED-404</h1>",
      );

      const { renderNotFound } = await freshRuntime();
      const response = await renderNotFound(
        new Request("https://x.test/missing", { headers }),
      );

      expect(response.status).toBe(404);
      expect(await response.text()).toContain("BRANDED-404");
    },
  );

  it.each(plainRequests)(
    "serves a plain 404 when the client named a non-HTML type: %s",
    async (_label, headers) => {
      await fs.writeFile(
        path.join(bundleRoot, "404.html"),
        "<h1>BRANDED-404</h1>",
      );

      const { renderNotFound } = await freshRuntime();
      const response = await renderNotFound(
        new Request("https://x.test/api/missing", { headers }),
      );

      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not Found");
    },
  );

  it("falls back to a bare 404 when the app ships no error page", async () => {
    const { renderNotFound } = await freshRuntime();
    const response = await renderNotFound(
      new Request("https://x.test/missing", {
        headers: { accept: "text/html" },
      }),
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
  });
});

/**
 * Astro does not RENDER a prerendered `404.astro`/`500.astro` on error — it FETCHES
 * the emitted HTML: `App#renderError` builds `<base>/500.html` from the request URL
 * and calls the `prerenderedErrorPageFetch` hook, defaulting to global `fetch`.
 *
 * Measured on a deployment before this was wired: that default fetch resolved to our
 * own server, which has no route for `/500.html`, so every server error answered with
 * Astro's generic "404: Not Found" page under a 500 status — `<title>404: Not Found`,
 * `Path: /500.html` — while the app's real `500.html` sat in the bundle beside it.
 */
describe("Astro's prerendered error page comes from the bundle", () => {
  it("answers /500.html with the app's own page", async () => {
    await fs.writeFile(
      path.join(bundleRoot, "500.html"),
      "<h1>BRANDED-500</h1>",
    );

    const { fetchPrerenderedErrorPage } = await freshRuntime();
    const response = await fetchPrerenderedErrorPage("https://x.test/500.html");

    expect(response.status).toBe(200); // Astro overrides the status itself.
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("BRANDED-500");
  });

  it("answers /404.html with the app's own page", async () => {
    await fs.writeFile(
      path.join(bundleRoot, "404.html"),
      "<h1>BRANDED-404</h1>",
    );

    const { fetchPrerenderedErrorPage } = await freshRuntime();
    const response = await fetchPrerenderedErrorPage("https://x.test/404.html");

    expect(await response.text()).toContain("BRANDED-404");
  });

  it("finds the page when the app is served under a base path", async () => {
    // Astro builds the URL as `<base>/500.html`, so the base must not hide it.
    await fs.writeFile(
      path.join(bundleRoot, "500.html"),
      "<h1>BRANDED-500</h1>",
    );

    const { fetchPrerenderedErrorPage } = await freshRuntime();
    const response = await fetchPrerenderedErrorPage(
      "https://x.test/docs/500.html",
    );

    expect(await response.text()).toContain("BRANDED-500");
  });

  it("falls back to Astro's own fetch when the bundle has no such page", async () => {
    // An app that ships no 500.astro keeps whatever behaviour it had.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("FROM-FETCH", { status: 200 }));

    const { fetchPrerenderedErrorPage } = await freshRuntime();
    const response = await fetchPrerenderedErrorPage("https://x.test/500.html");

    expect(fetchSpy).toHaveBeenCalledWith("https://x.test/500.html");
    expect(await response.text()).toBe("FROM-FETCH");
  });

  it("is handed to every app.render call, so no path misses it", async () => {
    // Two call sites — the matched route in the shared handler and the unmatched
    // path — and a render that forgets the hook silently reverts to the HTTP
    // fetch that produced the wrong page.
    const source = await fs.readFile(
      new URL("../src/runtime/server.ts", import.meta.url),
      "utf-8",
    );
    const renders = [...source.matchAll(/app\.render\(request,\s*([^)]*)\)/g)];

    expect(renders).toHaveLength(2);
    for (const [, args] of renders) {
      expect(args).toContain("renderOptions");
    }
    // The shared options carry the hook, the cookie header, and the locals a
    // middleware compute forwarded.
    expect(source).toMatch(
      /function renderOptions\(request: Request\) \{[\s\S]*?prerenderedErrorPageFetch: fetchPrerenderedErrorPage,[\s\S]*?locals: localsOf\(request\),[\s\S]*?\}/,
    );
  });

  it("verifies the forwarded locals header exactly once per request", async () => {
    // The gate admits or refuses; everything downstream reads what it attached. A
    // second verification would repeat the HMAC and log the same complaint twice.
    const source = await fs.readFile(
      new URL("../src/runtime/server.ts", import.meta.url),
      "utf-8",
    );
    const calls = source.match(/readForwardedLocals\(/g) ?? [];

    // One import, one call.
    expect(calls).toHaveLength(1);
    expect(source).toMatch(
      /async function admitLocals\([\s\S]*?readForwardedLocals\(request\)/,
    );
  });

  it("reaches Astro through renderUnmatched", async () => {
    const { renderUnmatched } = await freshRuntime();
    let seen: Record<string, unknown> | undefined;
    const app = {
      match: () => undefined,
      render: async (_request: Request, options: Record<string, unknown>) => {
        seen = options;
        return new Response("ok", { status: 200 });
      },
    } as any;

    await renderUnmatched(app, new Request("https://x.test/anything"));

    expect(typeof seen?.prerenderedErrorPageFetch).toBe("function");
    expect(seen?.addCookieHeader).toBe(true);
  });
});

describe("unmatched requests reach Astro", () => {
  /**
   * Middleware runs for unmatched paths — measured on a real build:
   * `app.match("/blocked")` returns NONE while `app.render` returns the
   * middleware's own 403. Short-circuiting on a failed match therefore disabled
   * middleware for exactly the interception and rewrite patterns it exists for.
   *
   * The same call THROWS when the app's `404.astro` is prerendered (Astro strips
   * the page function and raises `FailedToFindPageMapSSR`), which must read as "no
   * answer" rather than a server fault — treating it as one turned every 404 on
   * such an app into a 500.
   */
  it("returns what Astro produced when it answered", async () => {
    const { renderUnmatched } = await freshRuntime();
    const app = {
      render: async () =>
        new Response("BLOCKED-BY-MIDDLEWARE", { status: 403 }),
    } as any;

    const response = await renderUnmatched(
      app,
      new Request("https://x.test/blocked"),
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toBe("BLOCKED-BY-MIDDLEWARE");
  });

  it("propagates a genuine failure instead of reporting 404", async () => {
    // A blanket catch here reported 404 for middleware auth failures, rewrite
    // errors and Astro bugs alike — and since the 500 path owns the logging, those
    // failures disappeared from the logs too.
    const { renderUnmatched } = await freshRuntime();
    const app = {
      match: () => undefined,
      render: async () => {
        throw new Error("middleware blew up");
      },
    } as any;

    await expect(
      renderUnmatched(app, new Request("https://x.test/nope")),
    ).rejects.toThrow("middleware blew up");
  });

  it("renders even when the 404 route is prerendered, so the framework decides", async () => {
    // A pre-check used to skip this render whenever `/404` was prerendered, on the
    // grounds that it could only raise FailedToFindPageMapSSR. With
    // prerenderedErrorPageFetch wired that is no longer true, and skipping it made
    // the adapter answer for the framework: middleware, rewrites and Astro's own
    // error pipeline never saw the request. Measured live: an on-demand 404.astro
    // app answers `/blocked` with the middleware's 403.
    await fs.writeFile(
      path.join(bundleRoot, "404.html"),
      "<h1>BRANDED-404</h1>",
    );
    const { renderUnmatched } = await freshRuntime();
    let rendered = false;
    const app = {
      match: (_req: Request, allowPrerendered?: boolean) =>
        allowPrerendered ? ({ prerender: true } as any) : undefined,
      render: async () => {
        rendered = true;
        return new Response("BLOCKED-BY-MIDDLEWARE", { status: 403 });
      },
    } as any;

    const response = await renderUnmatched(
      app,
      new Request("https://x.test/blocked", {
        headers: { accept: "text/html" },
      }),
    );

    expect(rendered).toBe(true);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("BLOCKED-BY-MIDDLEWARE");
  });

  it("keeps the emitted 404 page when the prerendered route answers empty", async () => {
    // The other half: a prerendered 404 that Astro could not reach still gets the
    // app's own page rather than a bare body.
    await fs.writeFile(
      path.join(bundleRoot, "404.html"),
      "<h1>BRANDED-404</h1>",
    );
    const { renderUnmatched } = await freshRuntime();
    const app = {
      match: () => undefined,
      render: async () => new Response("", { status: 404 }),
    } as any;

    const response = await renderUnmatched(
      app,
      new Request("https://x.test/nope", { headers: { accept: "text/html" } }),
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("BRANDED-404");
  });

  it("does not hand Astro's HTML 404 to a client that asked for JSON", async () => {
    // Astro cannot know `/api/missing` wanted JSON. Letting its page through
    // unshaped changed the contract for every API and asset 404 on an app whose
    // 404 route renders on demand.
    const { renderUnmatched } = await freshRuntime();
    const app = {
      match: () => undefined,
      render: async () =>
        new Response("<h1>astro 404 page</h1>", {
          status: 404,
          headers: { "content-type": "text/html", "x-mw": "ran" },
        }),
    } as any;

    const response = await renderUnmatched(
      app,
      new Request("https://x.test/api/missing", {
        headers: { accept: "application/json" },
      }),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toContain("text/html");
    expect(await response.text()).toBe("Not Found");
    // Whatever middleware set on that response survives the substitution.
    expect(response.headers.get("x-mw")).toBe("ran");
  });

  it("shapes it for an API client whose header ends in a wildcard too", async () => {
    // The axios default. A rule keyed on the mere presence of `*\/*` sent this
    // client Astro's HTML page.
    const { renderUnmatched } = await freshRuntime();
    const app = {
      match: () => undefined,
      render: async () =>
        new Response("<h1>astro 404 page</h1>", {
          status: 404,
          headers: { "content-type": "text/html" },
        }),
    } as any;

    const response = await renderUnmatched(
      app,
      new Request("https://x.test/api/missing", {
        headers: { accept: "application/json, text/plain, */*" },
      }),
    );

    expect(await response.text()).toBe("Not Found");
  });

  it("keeps a non-HTML 404 body the app produced on purpose", async () => {
    // An on-demand endpoint answering 404 with JSON owns its response.
    const { renderUnmatched } = await freshRuntime();
    const app = {
      match: () => undefined,
      render: async () =>
        new Response('{"error":"nope"}', {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    } as any;

    const response = await renderUnmatched(
      app,
      new Request("https://x.test/api/missing", {
        headers: { accept: "application/json" },
      }),
    );

    expect(await response.text()).toBe('{"error":"nope"}');
  });

  it("still treats the missing-page-function failure as a 404", async () => {
    await fs.writeFile(
      path.join(bundleRoot, "404.html"),
      "<h1>BRANDED-404</h1>",
    );
    const { renderUnmatched } = await freshRuntime();
    const missingPageFunction = new Error(
      'The module for route "/404" does not have a valid page function.',
    );
    missingPageFunction.name = "FailedToFindPageMapSSR";
    const app = {
      match: () => undefined,
      render: async () => {
        throw missingPageFunction;
      },
    } as any;

    const response = await renderUnmatched(
      app,
      new Request("https://x.test/nope", { headers: { accept: "text/html" } }),
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("BRANDED-404");
  });

  it("keeps headers the response carried when substituting an empty 404 body", async () => {
    // Middleware may have set cookies or security headers on that 404.
    await fs.writeFile(
      path.join(bundleRoot, "404.html"),
      "<h1>BRANDED-404</h1>",
    );
    const { renderUnmatched } = await freshRuntime();
    const app = {
      match: () => undefined,
      render: async () =>
        new Response("", { status: 404, headers: { "x-mw": "ran" } }),
    } as any;

    const response = await renderUnmatched(
      app,
      new Request("https://x.test/nope", { headers: { accept: "text/html" } }),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("x-mw")).toBe("ran");
    expect(await response.text()).toContain("BRANDED-404");
  });

  it("finds the error page without depending on cwd or LAMBDA_TASK_ROOT", async () => {
    // Measured on a deployment: LAMBDA_TASK_ROOT is UNSET in this runtime, so a
    // lookup anchored only on it silently found nothing.
    delete process.env.LAMBDA_TASK_ROOT;
    await fs.writeFile(
      path.join(bundleRoot, "404.html"),
      "<h1>BRANDED-404</h1>",
    );
    const cwd = process.cwd();
    process.chdir(bundleRoot);
    try {
      const { renderNotFound } = await freshRuntime();
      const response = await renderNotFound(
        new Request("https://x.test/nope", {
          headers: { accept: "text/html" },
        }),
      );

      expect(await response.text()).toContain("BRANDED-404");
    } finally {
      process.chdir(cwd);
    }
  });
});
