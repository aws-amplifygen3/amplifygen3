import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { buildOutputFromHookData } from "../src/integration";
import { ManifestGenerator } from "../src/adapter/manifest_generator";

/**
 * The `astro:routes:resolved` data shape — the fallback used when
 * `astro:build:done` supplies no routes.
 *
 * It is a genuinely different shape from the build:done one, and every
 * classification branch has to cope with the difference:
 *
 *   - `isPrerendered` IS present and accurate (build:done omits it);
 *   - `distURL` is absent (build:done carries it), so nothing says which files a
 *     route emitted;
 *   - the template lives in `pattern` as a STRING (build:done calls it `route`),
 *     while the compiled matcher is `patternRegex` (build:done calls it `pattern`).
 *
 * The entries below are transcribed from a real Astro 5.17 build of a fixture
 * covering every route class — including the compiled `patternRegex` every resolved
 * route carries, which an earlier version of this fixture omitted and thereby
 * misrepresented the shape.
 */
let distDir: string;

beforeEach(async () => {
  distDir = await fs.mkdtemp(path.join(os.tmpdir(), "astro-resolved-"));
  await fs.ensureDir(path.join(distDir, "client"));
});

afterEach(async () => {
  await fs.remove(distDir);
});

/** Writes a prerendered file where Astro puts it under `buildOutput: "server"`. */
async function emit(relative: string): Promise<void> {
  const full = path.join(distDir, "client", relative);
  await fs.ensureDir(path.dirname(full));
  await fs.writeFile(full, relative.endsWith(".html") ? "<html></html>" : "x");
}

/**
 * From `astro:routes:resolved` on Astro 5.17: no `distURL`, the template in
 * `pattern`, and a compiled `patternRegex` for every route — dynamic ones included.
 */
const RESOLVED_ROUTES = [
  {
    pattern: "/_server-islands/[name]",
    patternRegex: /^\/_server-islands\/([^/]+?)\/?$/,
    type: "page",
    isPrerendered: false,
    params: ["name"],
    origin: "internal",
  },
  {
    pattern: "/_image",
    patternRegex: /^\/_image\/?$/,
    type: "endpoint",
    isPrerendered: false,
    pathname: "/_image",
    params: [],
    origin: "internal",
  },
  {
    pattern: "/404",
    patternRegex: /^\/404\/?$/,
    type: "page",
    isPrerendered: true,
    pathname: "/404",
    params: [],
    origin: "project",
  },
  {
    pattern: "/api/dyn.json",
    patternRegex: /^\/api\/dyn\.json\/?$/,
    type: "endpoint",
    isPrerendered: false,
    pathname: "/api/dyn.json",
    params: [],
    origin: "project",
  },
  {
    pattern: "/blog/[slug]",
    patternRegex: /^\/blog\/([^/]+?)\/?$/,
    type: "page",
    isPrerendered: true,
    params: ["slug"],
    origin: "project",
  },
  {
    pattern: "/feed/[slug].xml",
    patternRegex: /^\/feed\/([^/]+?)\.xml\/?$/,
    type: "endpoint",
    isPrerendered: false,
    params: ["slug"],
    origin: "project",
  },
  {
    pattern: "/live",
    patternRegex: /^\/live\/?$/,
    type: "page",
    isPrerendered: false,
    pathname: "/live",
    params: [],
    origin: "project",
  },
  {
    pattern: "/static-ep.json",
    patternRegex: /^\/static-ep\.json\/?$/,
    type: "endpoint",
    isPrerendered: true,
    pathname: "/static-ep.json",
    params: [],
    origin: "project",
  },
  {
    pattern: "/",
    patternRegex: /^\/$/,
    type: "page",
    isPrerendered: true,
    pathname: "/",
    params: [],
    origin: "project",
  },
];

/**
 * The same routes described by TEMPLATE ALONE.
 *
 * Synthetic, unlike the fixture above: no Astro version reports routes this way. It
 * stands in for a caller that describes routes without a compiled matcher — the
 * compatibility shim, a future hook shape — and every classification result below
 * has to come out the same, because `patternRegex` is a convenience of the route
 * data rather than a property of the route.
 */
const TEMPLATE_ONLY_ROUTES = RESOLVED_ROUTES.map(
  ({ patternRegex: _patternRegex, ...route }) => route,
);

/** Emits what that build put on disk, including two `public/` assets. */
async function emitBuildOutput(): Promise<void> {
  await emit("index.html");
  await emit("404.html");
  await emit("blog/a/index.html");
  await emit("blog/b/index.html");
  await emit("static-ep.json");
  // A `public/` file no route emitted, on a path the dynamic `/feed/[slug].xml`
  // also matches.
  await emit("feed/news.xml");
}

async function classify(routes: unknown[] = RESOLVED_ROUTES) {
  await emitBuildOutput();
  return buildOutputFromHookData(routes as any[], distDir, "", "ignore", true);
}

describe("astro:routes:resolved fallback shape", () => {
  it("classifies concrete prerendered pages as static", async () => {
    const output = await classify();

    expect(output.pages["/"]).toMatchObject({ isStatic: true });
    expect(output.pages["/404"]).toMatchObject({ isStatic: true });
    expect(output.ssrRoutes["/"]).toBeUndefined();
  });

  it("keeps concrete on-demand pages and endpoints on the compute", async () => {
    const output = await classify();

    expect(output.ssrRoutes["/live"]).toBeDefined();
    expect(output.ssrRoutes["/api/dyn.json"]).toBeDefined();
    expect(output.ssrRoutes["/live"]?.prerenderedFallback).toBeFalsy();
    expect(output.ssrRoutes["/api/dyn.json"]?.prerenderedFallback).toBeFalsy();
  });

  it("gives a concrete prerendered endpoint a static route of its own", async () => {
    // With no distURL, the route's own pathname is the only source for this — and
    // without it the endpoint had no route at all, losing to any dynamic compute
    // pattern that also matched.
    const output = await classify();

    expect(output.staticFirstPaths).toContain("/static-ep.json");
    expect(output.ssrRoutes["/static-ep.json"]).toBeUndefined();
  });

  it("expands a prerendered dynamic page from its template string", async () => {
    // `pattern` is a string here, so there is no compiled matcher; a derived one is
    // what finds the already-built children. Without it every child fell through to
    // a compute route that cannot render a prerendered route — a 404 per page.
    const output = await classify();

    expect(output.pages["/blog/a"]).toMatchObject({ isStatic: true });
    expect(output.pages["/blog/b"]).toMatchObject({ isStatic: true });
    expect(output.ssrRoutes["/blog/[slug]"]?.prerenderedFallback).toBe(true);
  });

  it("keeps an on-demand dynamic endpoint on the compute", async () => {
    const output = await classify();

    expect(output.ssrRoutes["/feed/[slug].xml"]).toBeDefined();
    expect(
      output.ssrRoutes["/feed/[slug].xml"]?.prerenderedFallback,
    ).toBeFalsy();
  });

  it("never counts injected routes as evidence of on-demand rendering", async () => {
    const output = await classify();

    expect(
      output.ssrRoutes["/_server-islands/[name]"]?.prerenderedFallback,
    ).toBe(true);
  });

  it("produces a manifest where every built path is served statically", async () => {
    const output = await classify();
    const manifest = new ManifestGenerator("default").generate(
      output,
      [],
      [],
      [],
      "ignore",
      false,
      "",
      undefined,
    );

    const serving = (p: string) =>
      manifest.routes.find((r) => new RegExp(r.source).test(p));

    // Built output must not be shadowed by a compute route.
    for (const builtPath of ["/", "/404", "/blog/a", "/static-ep.json"]) {
      expect(serving(builtPath)?.target.kind, builtPath).toBe("static");
    }
    // On-demand routes still reach the compute.
    for (const livePath of ["/live", "/api/dyn.json", "/feed/anything.xml"]) {
      expect(serving(livePath)?.target.kind, livePath).toBe("compute");
    }
  });

  it("routes a public asset ahead of the dynamic route that would claim it", async () => {
    // Astro serves the asset — `App.match()` returns undefined for anything in
    // `manifest.assets` — so a compute route for the same path reaches a server
    // that refuses it. Verified on a deployment: 404 until the static route won.
    const output = await classify();

    expect(output.staticFirstPaths).toContain("/feed/news.xml");
  });

  it("routes a public asset ahead of a CONCRETE on-demand route too", async () => {
    // The gap this closes: a concrete route deliberately carries no patternRegex —
    // the manifest derives its pattern so trailing-slash config applies — and
    // skipping routes without one meant no concrete route was ever checked for a
    // collision. Reproduced on a deployment: `public/feed.xml` beside an on-demand
    // `/feed.xml` returned 404 with Astro's built-in page, for a file sitting in the
    // static output.
    await emit("api/dyn.json");
    const output = await classify();

    expect(output.staticFirstPaths).toContain("/api/dyn.json");
  });

  it("classifies the same whether or not a compiled matcher is supplied", async () => {
    // `patternRegex` is a convenience of the hook data. Losing it must not quietly
    // narrow the collision check to whichever routes happened to arrive with one.
    const withMatchers = await classify(RESOLVED_ROUTES);
    const templateOnly = await classify(TEMPLATE_ONLY_ROUTES);

    expect(new Set(templateOnly.staticFirstPaths)).toEqual(
      new Set(withMatchers.staticFirstPaths),
    );
    expect(Object.keys(templateOnly.pages).sort()).toEqual(
      Object.keys(withMatchers.pages).sort(),
    );
    expect(Object.keys(templateOnly.ssrRoutes).sort()).toEqual(
      Object.keys(withMatchers.ssrRoutes).sort(),
    );
  });
});
