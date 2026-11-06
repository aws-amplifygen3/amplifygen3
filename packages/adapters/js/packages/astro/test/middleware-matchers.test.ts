import { describe, it, expect, vi } from "vitest";
import {
  generateMiddlewareSection,
  ManifestGenerator,
  toFancyRegex,
  validateRouteRegex,
} from "../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";

/**
 * The catch-all for a caller with no view of the output tree: every path EXCEPT the
 * hashed build output and anything whose last segment looks like a file.
 *
 * Shape is the fallback proxy for "a static file answers this". A build that reports its
 * emitted files gets them named instead — see "static files are named, not guessed".
 */
const CATCH_ALL = "^(?!/_astro/)(?!.*\\.[^/]*$).*$";

// --- Helpers ---

function makeHybridBuildOutput(
  pages: Record<string, { path: string; htmlPath: string }> = {},
  ssrRoutes: Record<
    string,
    { path: string; entrypoint: string; patternRegex?: string; type?: string }
  > = {},
  /**
   * The files the build emitted, as the integration reports them. Left absent by
   * callers testing the no-view-of-the-output-tree fallback.
   */
  staticFilePaths?: string[],
): AstroBuildOutput {
  const pagesRecord: AstroBuildOutput["pages"] = {};
  for (const [route, info] of Object.entries(pages)) {
    pagesRecord[route] = {
      path: info.path,
      isStatic: true,
      isDynamic: false,
      htmlPath: info.htmlPath,
    };
  }
  const ssrRecord: AstroBuildOutput["ssrRoutes"] = {};
  for (const [route, info] of Object.entries(ssrRoutes)) {
    ssrRecord[route] = {
      path: info.path,
      isDynamic: route.includes("["),
      entrypoint: info.entrypoint,
      patternRegex: info.patternRegex,
      type: info.type as any,
    };
  }
  return {
    buildMode: "hybrid",
    pages: pagesRecord,
    ssrRoutes: ssrRecord,
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.x",
    ...(staticFilePaths ? { staticFilePaths } : {}),
  };
}

// --- Unit Tests ---

describe("toFancyRegex", () => {
  it("passes through a simple anchored path pattern", () => {
    expect(toFancyRegex("^/about$")).toBe("^/about$");
  });

  it("passes through dynamic segment pattern", () => {
    const pattern = "^/blog/([^/]+?)(?:/)?$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("passes through catch-all pattern", () => {
    const pattern = "^/docs/(.+?)(?:/)?$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("passes through negative lookahead pattern", () => {
    const pattern = "^(?!/_astro).*$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("throws on invalid regex", () => {
    expect(() => toFancyRegex("^/api/(unclosed")).toThrow(
      /Regex pattern rejected by Amplify's fancy-regex engine/,
    );
  });

  it("throws on unbalanced brackets", () => {
    expect(() => toFancyRegex("[abc")).toThrow(
      /Regex pattern rejected by Amplify's fancy-regex engine/,
    );
  });
});

describe("generateMiddlewareSection", () => {
  it("returns undefined when hasMiddleware is false", () => {
    expect(generateMiddlewareSection(false)).toBeUndefined();
  });

  it("returns catch-all matcher when no buildOutput provided", () => {
    const section = generateMiddlewareSection(
      true,
      undefined,
      undefined,
      "routes",
    );
    expect(section).toBeDefined();
    expect(section!.preCache.matcher).toHaveLength(1);
    expect(section!.preCache.matcher[0].source).toBe(CATCH_ALL);
  });

  it("sets computeName to 'middleware'", () => {
    const section = generateMiddlewareSection(
      true,
      undefined,
      undefined,
      "routes",
    );
    expect(section!.preCache.computeName).toBe("middleware");
  });

  it("asks the router for the request body", () => {
    // Astro middleware may read `context.request.json()` — auth on a POST, webhook
    // signature checks — and does so inside the render in classic mode. The Next and
    // OpenNext adapters ask for the body the same way.
    const section = generateMiddlewareSection(
      true,
      undefined,
      undefined,
      "routes",
    );
    expect(section!.preCache.includeBody).toBe(true);
  });

  it("generates per-route matchers from SSR routes with patternRegex", () => {
    const buildOutput = makeHybridBuildOutput(
      {},
      {
        "/api/hello": {
          path: "/api/hello",
          entrypoint: "entry.mjs",
          patternRegex: "^/api/hello(?:/)?$",
          type: "endpoint",
        },
        "/dashboard": {
          path: "/dashboard",
          entrypoint: "entry.mjs",
          patternRegex: "^/dashboard(?:/)?$",
          type: "page",
        },
      },
    );

    const section = generateMiddlewareSection(
      true,
      buildOutput,
      undefined,
      "routes",
    );
    const sources = section!.preCache.matcher.map((m) => m.source);

    expect(sources).toContain("^/api/hello(?:/)?$");
    expect(sources).toContain("^/dashboard(?:/)?$");
    // Catch-all fallback always appended
    expect(sources).toContain(CATCH_ALL);
  });

  it("converts route paths when patternRegex is not available", () => {
    const buildOutput = makeHybridBuildOutput(
      {},
      {
        "/api/hello": {
          path: "/api/hello",
          entrypoint: "entry.mjs",
        },
      },
    );

    const section = generateMiddlewareSection(
      true,
      buildOutput,
      undefined,
      "routes",
    );
    const sources = section!.preCache.matcher.map((m) => m.source);

    // Should have a converted pattern for /api/hello plus catch-all
    expect(sources.length).toBeGreaterThanOrEqual(2);
    const apiMatcher = sources.find((s) => s !== CATCH_ALL);
    expect(apiMatcher).toBeDefined();
    expect(new RegExp(apiMatcher!).test("/api/hello")).toBe(true);
  });

  it("handles catch-all SSR route /* without duplication", () => {
    const buildOutput = makeHybridBuildOutput(
      {},
      {
        "/*": {
          path: "/*",
          entrypoint: "entry.mjs",
        },
      },
    );

    const section = generateMiddlewareSection(
      true,
      buildOutput,
      undefined,
      "routes",
    );
    const catchAllCount = section!.preCache.matcher.filter(
      (m) => m.source === CATCH_ALL,
    ).length;

    // /* converts to ^/.*$ which is the same as the fallback — should not duplicate
    expect(catchAllCount).toBe(1);
  });

  it("names prerendered pages as well as on-demand routes", () => {
    // In edge mode middleware is consulted before the router resolves a route, so a
    // prerendered page is exactly the case it exists to intercept — naming it makes it
    // match whatever its URL looks like, rather than relying on the catch-all.
    const buildOutput = makeHybridBuildOutput(
      { "/about": { path: "/about", htmlPath: "about/index.html" } },
      {},
    );

    const sources = generateMiddlewareSection(
      true,
      buildOutput,
      undefined,
      "routes",
    )!.preCache.matcher.map((m) => m.source);

    expect(sources).toContain("^/about$");
    expect(sources).toContain(CATCH_ALL);
  });

  it("validates all generated patterns against fancy-regex", () => {
    const buildOutput = makeHybridBuildOutput(
      {},
      {
        "/api/[id]": {
          path: "/api/[id]",
          entrypoint: "entry.mjs",
          patternRegex: "^/api/([^/]+?)(?:/)?$",
          type: "endpoint",
        },
        "/blog/[...slug]": {
          path: "/blog/[...slug]",
          entrypoint: "entry.mjs",
          patternRegex: "^/blog/(.+?)(?:/)?$",
          type: "page",
        },
      },
    );

    const section = generateMiddlewareSection(
      true,
      buildOutput,
      undefined,
      "routes",
    );
    for (const matcher of section!.preCache.matcher) {
      expect(() => assertValidRegex(matcher.source)).not.toThrow();
    }
  });
});

describe("middleware section in full manifest generation", () => {
  it("includes per-route matchers when SSR routes have patternRegex", () => {
    const generator = new ManifestGenerator("default");
    const buildOutput = makeHybridBuildOutput(
      { "/about": { path: "/about", htmlPath: "about/index.html" } },
      {
        "/api/hello": {
          path: "/api/hello",
          entrypoint: "entry.mjs",
          patternRegex: "^/api/hello(?:/)?$",
          type: "endpoint",
        },
      },
    );
    const manifest = generator.generate(
      buildOutput,
      [],
      [],
      [],
      "ignore",
      true,
      "",
      undefined,
      undefined,
      "routes",
    );

    expect(manifest.middleware).toBeDefined();
    const sources = manifest.middleware!.preCache.matcher.map((m) => m.source);
    expect(sources).toContain("^/api/hello(?:/)?$");
    expect(sources).toContain(CATCH_ALL);
  });

  it("consults middleware for every request by default", () => {
    // Edge middleware exists to run ahead of routing, and authorization only holds if
    // it also covers assets and optimized images: `preCache` runs before the cache, so
    // it is the one place a private image can be kept out of a cached public response.
    const generator = new ManifestGenerator("default");
    const manifest = generator.generate(
      makeHybridBuildOutput(
        { "/about": { path: "/about", htmlPath: "about/index.html" } },
        {},
      ),
      [],
      [],
      [],
      "ignore",
      true,
    );

    const sources = manifest.middleware!.preCache.matcher.map((m) => m.source);
    expect(sources).toEqual(["^/.*$"]);
    for (const path of [
      "/",
      "/about",
      "/_astro/app.CafeBabe.js",
      "/logo.png",
      "/_image",
      "/nothing-here",
    ]) {
      expect(sources.some((source) => new RegExp(source).test(path))).toBe(
        true,
      );
    }
  });

  it("omits middleware section when hasMiddleware=false", () => {
    const generator = new ManifestGenerator("default");
    const buildOutput = makeHybridBuildOutput();
    const manifest = generator.generate(
      buildOutput,
      [],
      [],
      [],
      "ignore",
      false,
    );
    expect(manifest.middleware).toBeUndefined();
  });

  it("registers middleware compute entry when hasMiddleware=true", () => {
    const generator = new ManifestGenerator("default");
    const buildOutput = makeHybridBuildOutput();
    const manifest = generator.generate(
      buildOutput,
      [],
      [],
      [],
      "ignore",
      true,
    );
    expect(manifest.compute["middleware"]).toBeDefined();
    expect(manifest.compute["middleware"]).toMatchObject({
      runtime: "NodeJs-24.x",
      directory: "compute/middleware",
      entrypoint: "index.js",
    });
  });

  it("does not register middleware compute entry when hasMiddleware=false", () => {
    const generator = new ManifestGenerator("default");
    const buildOutput = makeHybridBuildOutput();
    const manifest = generator.generate(
      buildOutput,
      [],
      [],
      [],
      "ignore",
      false,
    );
    expect(manifest.compute["middleware"]).toBeUndefined();
  });

  it("coexists with default compute entry", () => {
    const generator = new ManifestGenerator("default");
    const buildOutput = makeHybridBuildOutput();
    const manifest = generator.generate(
      buildOutput,
      [],
      [],
      [],
      "ignore",
      true,
    );
    expect(manifest.compute["default"]).toBeDefined();
    expect(manifest.compute["middleware"]).toBeDefined();
    expect(Object.keys(manifest.compute)).toHaveLength(2);
  });

  it("validates all middleware matcher sources against fancy-regex", () => {
    const generator = new ManifestGenerator("default");
    const buildOutput = makeHybridBuildOutput(
      { "/about": { path: "/about", htmlPath: "about/index.html" } },
      { "/api/hello": { path: "/api/hello", entrypoint: "entry.mjs" } },
    );
    const manifest = generator.generate(
      buildOutput,
      [],
      [],
      [],
      "ignore",
      true,
    );

    expect(manifest.middleware).toBeDefined();
    for (const matcher of manifest.middleware!.preCache.matcher) {
      expect(() => assertValidRegex(matcher.source)).not.toThrow();
      expect(() => validateRouteRegex(matcher.source)).not.toThrow();
    }
  });
});

/**
 * Which URLs actually reach the middleware compute. In edge mode every matched request
 * costs a hop, and an app whose middleware redirects unauthenticated traffic would
 * answer its own stylesheet with a 302 — neither of which classic mode can do, because
 * a static asset never reaches a compute there.
 */
describe("what the middleware matchers reach", () => {
  const buildOutput = makeHybridBuildOutput(
    { "/": { path: "/", htmlPath: "index.html" } },
    {
      "/api/data.json": {
        path: "/api/data.json",
        entrypoint: "server/entry.mjs",
      },
      "/feed.xml": { path: "/feed.xml", entrypoint: "server/entry.mjs" },
      "/blog/[slug]": { path: "/blog/[slug]", entrypoint: "server/entry.mjs" },
    },
    ["/logo.png", "/fonts/inter.woff2"],
  );

  /** True when ANY matcher matches, which is how the router evaluates the list. */
  function reaches(path: string): boolean {
    const section = generateMiddlewareSection(
      true,
      buildOutput,
      undefined,
      "routes",
    );
    return section!.preCache.matcher.some((m) =>
      new RegExp(m.source).test(path),
    );
  }

  it.each([
    ["/", "the home page"],
    [
      "/redirect-test",
      "a path no route claims — how a middleware redirect works",
    ],
    ["/blog/post-1", "a dynamic route"],
    ["/api/data.json", "an endpoint whose path looks like a file"],
    ["/feed.xml", "likewise"],
    ["/docs/v1.2/intro", "a dot outside the last segment"],
    [
      "/legacy/feed.xml",
      "an unclaimed path that looks like a file — a rewrite middleware may want it",
    ],
    ["/v1/users.json", "likewise"],
    ["/gallery/deleted.png", "an asset path nothing emitted"],
  ])("reaches %s (%s)", (path) => {
    expect(reaches(path)).toBe(true);
  });

  it.each([
    ["/_astro/app.CafeBabe.js", "hashed build output"],
    ["/_astro/index.CafeBabe.css", "likewise"],
    ["/logo.png", "a public/ asset the build emitted"],
    ["/fonts/inter.woff2", "likewise, nested"],
  ])("does not reach %s (%s)", (path) => {
    expect(reaches(path)).toBe(false);
  });

  it("keeps every matcher valid for the router's regex engine", () => {
    // The exclusions use lookahead, which the data plane's fancy-regex must accept —
    // a pattern it rejects fails the whole manifest at deploy time.
    for (const matcher of generateMiddlewareSection(
      true,
      buildOutput,
      undefined,
      "routes",
    )!.preCache.matcher) {
      expect(() => assertValidRegex(matcher.source)).not.toThrow();
    }
  });
});

/**
 * A request arrives at the DEPLOYED path, so every pattern needs the app's `base`.
 * Astro's own patterns are base-less — the manifest's routes prepend it the same way —
 * and without that a based app matched nothing here: its middleware stopped running on
 * any route whose path looks like a file, because the catch-all excludes those by shape
 * and the explicit matcher for `/feed.xml` never matched `/docs/feed.xml`.
 */
describe("based apps", () => {
  const basedOutput = () => ({
    ...makeHybridBuildOutput(
      { "/": { path: "/", htmlPath: "index.html" } },
      {
        "/feed.xml": { path: "/feed.xml", entrypoint: "entry.mjs" },
        "/posts/[slug]": { path: "/posts/[slug]", entrypoint: "entry.mjs" },
      },
      // Astro emits `public/` files at the root of the client tree whatever the base,
      // so the build reports them base-less and the matcher has to add it.
      ["/logo.png"],
    ),
    basePath: "/docs",
  });

  const narrowed = () =>
    generateMiddlewareSection(
      true,
      basedOutput(),
      "/_image",
      "routes",
    )!.preCache.matcher.map((m) => m.source);

  it("prefixes every explicit matcher with the base", () => {
    const sources = narrowed();

    expect(sources).toContain("^/docs/feed\\.xml$");
    expect(
      sources.some((s) => s.startsWith("^/docs") && s.includes("posts")),
    ).toBe(true);
  });

  it("reaches a dotted route at its deployed path", () => {
    const sources = narrowed();
    const reaches = (path: string) =>
      sources.some((source) => new RegExp(source).test(path));

    expect(reaches("/docs/feed.xml")).toBe(true);
    expect(reaches("/docs/posts/hello")).toBe(true);
    expect(reaches("/docs/nothing-here")).toBe(true);
  });

  it("excludes the based asset and image paths, not the unbased ones", () => {
    const sources = narrowed();
    const reaches = (path: string) =>
      sources.some((source) => new RegExp(source).test(path));

    expect(reaches("/docs/_astro/app.CafeBabe.js")).toBe(false);
    expect(reaches("/docs/logo.png")).toBe(false);
    expect(reaches("/docs/_image")).toBe(false);
  });

  it("matches the homepage at the bare base", () => {
    // `/docs` is where the index page lives — the manifest routes it there explicitly —
    // and the base-prefixed `^/docs/$` matches only `/docs/`.
    const sources = narrowed();

    expect(sources).toContain("^/docs(?:\\/)?$");
    expect(sources.some((s) => new RegExp(s).test("/docs"))).toBe(true);
  });

  it("keeps every based pattern valid for the router's engine", () => {
    for (const source of narrowed()) {
      expect(() => assertValidRegex(source)).not.toThrow();
    }
  });
});

/**
 * Which paths narrowed coverage skips, and why it names them instead of guessing.
 *
 * The point of the exclusion is "a static file already answers this, so classic mode
 * would not invoke a compute either". A file-SHAPED rule gets that wrong in one
 * direction that matters: `/legacy/feed.xml` is a rewrite or redirect a middleware is
 * entitled to make, and classic mode gives it the chance — the static lookup misses and
 * the request falls through to the render. The build knows exactly which files exist, so
 * it names them.
 */
describe("static files are named, not guessed", () => {
  const sourcesFor = (staticFilePaths?: string[]) =>
    generateMiddlewareSection(
      true,
      makeHybridBuildOutput(
        {},
        {
          "/api/data.json": { path: "/api/data.json", entrypoint: "e.mjs" },
        },
        staticFilePaths,
      ),
      "/_image",
      "routes",
    )!.preCache.matcher.map((m) => m.source);

  const reaches = (staticFilePaths: string[] | undefined, path: string) =>
    sourcesFor(staticFilePaths).some((source) => new RegExp(source).test(path));

  const EMITTED = ["/logo.png", "/fonts/inter.woff2", "/sitemap-index.xml"];

  it.each([
    ["/logo.png", "an emitted asset"],
    ["/fonts/inter.woff2", "likewise, nested"],
    [
      "/sitemap-index.xml",
      "an emitted file that a shape rule and this agree on",
    ],
  ])("skips %s (%s)", (path) => {
    expect(reaches(EMITTED, path)).toBe(false);
  });

  it.each([
    ["/legacy/feed.xml", "a legacy URL a rewrite middleware would claim"],
    ["/v1/users.json", "likewise"],
    ["/logo-2.png", "a near-miss of a real asset"],
    ["/fonts/missing.woff2", "an asset path in a real asset directory"],
  ])("reaches %s (%s), which a shape rule dropped", (path) => {
    expect(reaches(EMITTED, path)).toBe(true);
  });

  it("still lets a named route win over the file exclusion", () => {
    // Matchers are OR'd, so naming a route covers it even when a `public/` file sits at
    // the same path — the collision case the manifest routes to static first.
    expect(reaches(["/api/data.json"], "/api/data.json")).toBe(true);
  });

  it("escapes paths, so a file name cannot alter the pattern", () => {
    const sources = sourcesFor(["/logo (1).png", "/a+b.css"]);

    expect(reaches(["/logo (1).png", "/a+b.css"], "/logo (1).png")).toBe(false);
    // An unescaped `+` or `(` would either break compilation or match something else.
    for (const source of sources) {
      expect(() => assertValidRegex(source), source).not.toThrow();
    }
    expect(reaches(["/a+b.css"], "/aab.css")).toBe(true);
  });

  it("excludes nothing when the app emitted no files", () => {
    expect(reaches([], "/whatever.png")).toBe(true);
    expect(reaches([], "/page")).toBe(true);
  });

  it("falls back to shape when the output tree is unknown", () => {
    // The hook-data shim builds a manifest without ever looking at disk. Shape is all it
    // has, and dropping asset requests matters more there than the reverse.
    expect(reaches(undefined, "/logo.png")).toBe(false);
    expect(reaches(undefined, "/page")).toBe(true);
  });

  it("falls back to shape past the pattern budget, and says so", () => {
    // The pattern travels to the router as config and is evaluated per request, so an
    // app with thousands of `public/` files cannot have them all spelled out. Silently
    // narrowing coverage is the thing to avoid, hence the warning.
    const many = Array.from({ length: 4000 }, (_, i) => `/asset-${i}.png`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sources = sourcesFor(many);

      expect(sources[sources.length - 1]).toContain("(?!.*\\.[^/]*$)");
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("too many to name"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the named-file pattern valid for the router's engine", () => {
    for (const source of sourcesFor(EMITTED)) {
      expect(() => assertValidRegex(source), source).not.toThrow();
    }
  });
});

/**
 * `base` bounds middleware coverage in BOTH modes.
 *
 * A based app owns its base and everything under it, and nothing else: the manifest
 * routes no other path to it, so a matcher that reached wider would hand middleware URLs
 * the app cannot serve — where an auth rule answers 401, or a catch-all redirect fires,
 * for paths belonging to whatever else the domain hosts. It also bills a compute hop per
 * request to the whole domain.
 */
describe("coverage stops at the app's base", () => {
  const basedOutput = (): AstroBuildOutput => ({
    ...makeHybridBuildOutput(
      { "/": { path: "/", htmlPath: "index.html" } },
      { "/api/hello": { path: "/api/hello", entrypoint: "entry.mjs" } },
    ),
    basePath: "/docs",
  });

  const sourcesFor = (match: "all" | "routes") =>
    generateMiddlewareSection(
      true,
      basedOutput(),
      "/_image",
      match,
    )!.preCache.matcher.map((m) => m.source);

  const reaches = (match: "all" | "routes", path: string) =>
    sourcesFor(match).some((source) => new RegExp(source).test(path));

  describe.each(["all", "routes"] as const)("%s", (match) => {
    it.each([
      ["/", "the domain root, which the app does not serve"],
      ["/favicon.ico", "a root asset outside the app"],
      ["/other-app/page", "another mount point's URL"],
      ["/docsxyz", "a path that merely starts like the base"],
    ])("does not reach %s (%s)", (path) => {
      expect(reaches(match, path)).toBe(false);
    });

    it.each([
      ["/docs", "the homepage, whose URL is the bare base"],
      ["/docs/", "and its trailing-slash spelling"],
      ["/docs/api/hello", "a route the app declares"],
      ["/docs/nothing-here", "an unclaimed path under the app"],
    ])("reaches %s (%s)", (path) => {
      expect(reaches(match, path)).toBe(true);
    });
  });

  it("still covers assets and optimized images under the default coverage", () => {
    // The reason `"all"` is the default: `preCache` runs before the cache, so it is the
    // one place an auth middleware can keep a private image out of a cached public
    // response. Narrowing to the base must not narrow that.
    for (const path of [
      "/docs/_astro/app.CafeBabe.js",
      "/docs/logo.png",
      "/docs/_image",
    ]) {
      expect(reaches("all", path), path).toBe(true);
    }
  });

  it("leaves an app with no base covering everything", () => {
    const sources = generateMiddlewareSection(
      true,
      makeHybridBuildOutput({ "/": { path: "/", htmlPath: "index.html" } }, {}),
      undefined,
      "all",
    )!.preCache.matcher.map((m) => m.source);

    expect(sources).toEqual(["^/.*$"]);
  });

  it("keeps every based pattern valid for the router's engine", () => {
    // The base-scoped catch-all combines lookahead exclusions with a literal prefix,
    // which the data plane's fancy-regex has to accept — a pattern it rejects fails the
    // whole manifest at deploy time.
    for (const match of ["all", "routes"] as const) {
      for (const source of sourcesFor(match)) {
        expect(() => assertValidRegex(source), source).not.toThrow();
      }
    }
  });
});

/**
 * The image endpoint is the one route whose owner decides whether middleware should see
 * it. When Amplify's optimizer answers it, narrowed coverage skips it — those requests
 * reach no compute in classic mode either. When the APP owns the endpoint, it is a route
 * like any other.
 */
describe("the image endpoint under narrowed coverage", () => {
  const output = () =>
    makeHybridBuildOutput(
      {},
      { "/_image": { path: "/_image", entrypoint: "entry.mjs" } },
    );

  it("is skipped when the optimizer owns it", () => {
    const sources = generateMiddlewareSection(
      true,
      output(),
      "/_image",
      "routes",
    )!.preCache.matcher.map((m) => m.source);

    expect(sources.some((s) => new RegExp(s).test("/_image"))).toBe(false);
    expect(sources.some((s) => new RegExp(s).test("/_image/"))).toBe(false);
  });

  it("is matched when the app owns it", () => {
    const sources = generateMiddlewareSection(
      true,
      output(),
      undefined,
      "routes",
    )!.preCache.matcher.map((m) => m.source);

    expect(sources.some((s) => new RegExp(s).test("/_image"))).toBe(true);
  });

  it("is always matched under the default coverage", () => {
    // Authorization only holds if it covers optimized images too: preCache runs before
    // the cache, so this is the one place a private image can be kept out of a cached
    // public response.
    const sources = generateMiddlewareSection(
      true,
      output(),
      "/_image",
    )!.preCache.matcher.map((m) => m.source);

    expect(sources.some((s) => new RegExp(s).test("/_image"))).toBe(true);
  });
});
