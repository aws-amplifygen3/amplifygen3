import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { buildOutputFromHookData } from "../src/integration";
import { ManifestGenerator } from "../src/adapter/manifest_generator";

/**
 * Unit coverage for the build-time integration path's handling of
 * pre-rendered dynamic routes (getStaticPaths + prerender).
 *
 * Under `buildOutput: "server"` Astro reports every route as
 * isPrerendered: false and only exposes the dynamic *template* (e.g.
 * /blog/[slug]) via the astro:build:done hook — never the concrete
 * /blog/hello-world paths. buildOutputFromHookData must therefore cross-
 * reference the route's compiled pattern against the HTML emitted on disk,
 * registering each concrete page as static while still keeping the dynamic
 * template as a compute route for params not covered by getStaticPaths.
 *
 * These tests drive buildOutputFromHookData directly (it owns the
 * classification logic) and then run the result through ManifestGenerator to
 * assert the final emitted routes.
 */

let distDir: string;

/**
 * Astro's hook route data shape for the /blog/[slug] dynamic page.
 *
 * Mirrors what Astro 5 passes to astro:build:done for a dynamic route:
 *  - `route`: the string template (no concrete `pathname`)
 *  - `pattern`: the compiled RegExp matcher (`patternRegex` is absent here)
 *  - `prerender`: false even when getStaticPaths pre-rendered pages, under
 *    buildOutput: "server"
 */
function blogSlugRoute() {
  return {
    pathname: undefined,
    route: "/blog/[slug]",
    pattern: /^\/blog\/([^/]+?)\/$/,
    prerender: false,
    type: "page",
  };
}

function writeHtml(relPath: string): void {
  const full = path.join(distDir, "client", relPath);
  fs.ensureDirSync(path.dirname(full));
  fs.writeFileSync(full, "<!doctype html><title>x</title>");
}

beforeEach(async () => {
  distDir = await fs.mkdtemp(path.join(os.tmpdir(), "astro-prerender-dyn-"));
  // Server-mode build: pre-rendered HTML lives under dist/client/.
  fs.ensureDirSync(path.join(distDir, "client"));
});

afterEach(async () => {
  await fs.remove(distDir);
});

describe("buildOutputFromHookData — pre-rendered dynamic routes", () => {
  it("expands a pre-rendered dynamic route into per-path static pages", () => {
    writeHtml("blog/hello-world/index.html");
    writeHtml("blog/astro-features/index.html");

    const out = buildOutputFromHookData(
      [blogSlugRoute()],
      distDir,
      "",
      "always",
      true,
    );

    // Each concrete pre-rendered path becomes its own static page.
    expect(out.pages["/blog/hello-world"]).toMatchObject({
      isStatic: true,
      isDynamic: false,
      htmlPath: "blog/hello-world/index.html",
    });
    expect(out.pages["/blog/astro-features"]).toMatchObject({
      isStatic: true,
      isDynamic: false,
      htmlPath: "blog/astro-features/index.html",
    });
  });

  it("keeps the dynamic template as a compute route alongside static pages", () => {
    writeHtml("blog/hello-world/index.html");
    writeHtml("blog/astro-features/index.html");

    const out = buildOutputFromHookData(
      [blogSlugRoute()],
      distDir,
      "",
      "always",
      true,
    );

    // The /blog/[slug] template is still registered as an SSR/compute route
    // so params not produced by getStaticPaths resolve at runtime.
    const ssrKey = Object.keys(out.ssrRoutes).find((k) => k.includes("blog"));
    expect(ssrKey).toBeDefined();
    expect(out.ssrRoutes[ssrKey!]).toMatchObject({
      isDynamic: true,
      patternRegex: "^\\/blog\\/([^/]+?)\\/$",
    });
  });

  it("does not register concrete static pages when nothing was pre-rendered", () => {
    // No HTML on disk: a purely on-demand dynamic route (e.g. /products/[id]).
    const productsRoute = {
      pathname: undefined,
      route: "/products/[id]",
      pattern: /^\/products\/([^/]+?)\/$/,
      prerender: false,
      type: "page",
    };

    const out = buildOutputFromHookData(
      [productsRoute],
      distDir,
      "",
      "always",
      true,
    );

    expect(Object.keys(out.pages)).toHaveLength(0);
    const ssrKey = Object.keys(out.ssrRoutes).find((k) =>
      k.includes("products"),
    );
    expect(ssrKey).toBeDefined();
    expect(out.ssrRoutes[ssrKey!].isDynamic).toBe(true);
  });

  it("emits static routes for pre-rendered children plus a compute fallback in the final manifest", () => {
    writeHtml("blog/hello-world/index.html");
    writeHtml("blog/astro-features/index.html");

    const out = buildOutputFromHookData(
      [blogSlugRoute()],
      distDir,
      "",
      "always",
      true,
    );

    const manifest = new ManifestGenerator("default").generate(
      out,
      [],
      [],
      [],
      "always",
    );

    // Concrete blog posts are served statically (first-match wins ordering).
    const helloStatic = manifest.routes.find(
      (r) =>
        r.target.kind === "static" &&
        new RegExp(r.source).test("/blog/hello-world/"),
    );
    expect(helloStatic).toBeDefined();

    // The dynamic template still has a compute route for uncovered params.
    const blogCompute = manifest.routes.find(
      (r) =>
        r.target.kind === "compute" &&
        new RegExp(r.source).test("/blog/some-other-slug/"),
    );
    expect(blogCompute).toBeDefined();

    // The static child route must be ordered before the compute fallback so a
    // pre-rendered post is served as static, not routed to compute.
    const helloIdx = manifest.routes.findIndex(
      (r) =>
        r.target.kind === "static" &&
        new RegExp(r.source).test("/blog/hello-world/"),
    );
    const computeIdx = manifest.routes.findIndex(
      (r) =>
        r.target.kind === "compute" &&
        new RegExp(r.source).test("/blog/some-other-slug/"),
    );
    expect(helloIdx).toBeLessThan(computeIdx);
  });

  it("does not fold error pages into a broad dynamic catch-all", () => {
    writeHtml("404.html");
    writeHtml("500.html");
    writeHtml("docs/intro/index.html");

    const catchAllRoute = {
      pathname: undefined,
      route: "/[...slug]",
      pattern: /^(?:\/(.*?))?\/?$/,
      prerender: false,
      type: "page",
    };

    const out = buildOutputFromHookData(
      [catchAllRoute],
      distDir,
      "",
      "ignore",
      true,
    );

    // /404 and /500 are handled by the dedicated error-page path, never as
    // static children of a dynamic route.
    expect(out.pages["/404"]).toBeUndefined();
    expect(out.pages["/500"]).toBeUndefined();
  });
});
