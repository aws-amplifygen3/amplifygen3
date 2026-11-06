import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { amplifyAdapter, buildOutputFromHookData } from "../src/integration";

/**
 * Regression coverage for the `astro:routes:resolved` route wiring.
 *
 * Newer Astro removed `routes` from the `astro:build:done` hook (it now only
 * provides `{ pages, dir, assets }`) and moved route data to the
 * `astro:routes:resolved` hook, which delivers `IntegrationResolvedRoute[]`.
 * Those resolved routes express the template as a STRING `pattern`, the
 * compiled matcher as a RegExp `patternRegex`, and the prerender flag as
 * `isPrerendered` (RouteData.prerender).
 *
 * Before this was wired up, the adapter read the now-empty
 * `astro:build:done` `routes`, classified zero SSR routes, and
 * ComputeGenerator emitted a static stub server — so no SSR compute (and no
 * Amplify cache provider) shipped for a server-output app.
 *
 * These tests lock in (1) that the integration registers the
 * `astro:routes:resolved` hook, and (2) that buildOutputFromHookData
 * classifies the `IntegrationResolvedRoute` shape correctly.
 */

describe("amplifyAdapter() — astro:routes:resolved wiring", () => {
  it("registers the astro:routes:resolved hook", () => {
    const integration = amplifyAdapter();
    expect(integration.hooks).toHaveProperty("astro:routes:resolved");
    expect(typeof integration.hooks["astro:routes:resolved"]).toBe("function");
  });

  it("captures resolved routes without throwing (and tolerates missing routes)", () => {
    const integration = amplifyAdapter();
    const hook = integration.hooks["astro:routes:resolved"] as (a: {
      routes?: unknown;
    }) => void;

    expect(() =>
      hook({ routes: [{ pattern: "/x", patternRegex: /^\/x$/ }] }),
    ).not.toThrow();
    // A malformed payload (no routes array) must not throw.
    expect(() => hook({})).not.toThrow();
  });
});

describe("buildOutputFromHookData — IntegrationResolvedRoute shape", () => {
  let distDir: string;

  /**
   * Mirrors what the astro:routes:resolved hook delivers:
   *  - `pattern`: the STRING route template (RouteData.route)
   *  - `patternRegex`: the compiled RegExp matcher (RouteData.pattern)
   *  - `isPrerendered`: the prerender flag (RouteData.prerender)
   */
  function resolvedRoutes() {
    return [
      {
        pattern: "/",
        patternRegex: /^\/$/,
        pathname: "/",
        isPrerendered: true,
        type: "page",
      },
      {
        pattern: "/live",
        patternRegex: /^\/live\/?$/,
        pathname: "/live",
        isPrerendered: false,
        type: "page",
      },
      {
        pattern: "/weather/[city]",
        patternRegex: /^\/weather\/([^/]+?)\/?$/,
        pathname: undefined,
        isPrerendered: false,
        type: "page",
      },
    ];
  }

  beforeEach(async () => {
    distDir = await fs.mkdtemp(path.join(os.tmpdir(), "routes-resolved-"));
    // Server-mode build: prerendered HTML lives under dist/client/.
    fs.ensureDirSync(path.join(distDir, "client"));
    fs.writeFileSync(
      path.join(distDir, "client", "index.html"),
      "<!doctype html><title>home</title>",
    );
  });

  afterEach(async () => {
    await fs.remove(distDir);
  });

  it("classifies a prerendered route as a static page", () => {
    const out = buildOutputFromHookData(
      resolvedRoutes(),
      distDir,
      "",
      "ignore",
      true,
    );

    expect(out.pages["/"]).toMatchObject({
      isStatic: true,
      isDynamic: false,
    });
  });

  it("classifies a concrete on-demand route as an SSR compute route", () => {
    const out = buildOutputFromHookData(
      resolvedRoutes(),
      distDir,
      "",
      "ignore",
      true,
    );

    expect(out.ssrRoutes["/live"]).toMatchObject({
      isDynamic: false,
      type: "page",
    });
  });

  it("classifies a dynamic on-demand route (string pattern) as an SSR compute route with its regex", () => {
    const out = buildOutputFromHookData(
      resolvedRoutes(),
      distDir,
      "",
      "ignore",
      true,
    );

    // The template string `pattern` is used as the SSR route key, and the
    // RegExp `patternRegex` source is preserved for the manifest matcher.
    expect(out.ssrRoutes["/weather/[city]"]).toMatchObject({
      isDynamic: true,
      patternRegex: "^\\/weather\\/([^/]+?)\\/?$",
    });
  });

  it("produces at least one SSR route from a server-output app (no static stub)", () => {
    const out = buildOutputFromHookData(
      resolvedRoutes(),
      distDir,
      "",
      "ignore",
      true,
    );

    // The regression: resolved routes must yield SSR routes so ComputeGenerator
    // bundles the real server (and the Amplify cache provider) rather than a stub.
    expect(Object.keys(out.ssrRoutes).length).toBeGreaterThan(0);
    expect(out.buildMode).toBe("hybrid");
  });
});
