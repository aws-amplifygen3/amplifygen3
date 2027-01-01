import { describe, expect, it } from "vitest";
import {
  DEFAULT_CACHE_CONTROL,
  IMMUTABLE_CACHE_CONTROL,
  effectiveCacheControl,
  planRoutes,
  unmatchedCacheControlRules,
  type RoutePlanInput,
} from "../src/routes.js";

function plan(overrides: Partial<RoutePlanInput>) {
  return planRoutes({
    files: [],
    immutable: new Set(),
    assetsDir: "assets",
    base: "/",
    appType: "spa",
    ...overrides,
  });
}

const staticTarget = { kind: "static", cacheControl: DEFAULT_CACHE_CONTROL };
const immutableTarget = {
  kind: "static",
  cacheControl: IMMUTABLE_CACHE_CONTROL,
};
const rewriteTo = (targetUri: string) => ({
  methods: ["GET", "HEAD"],
  target: { kind: "rewrite", targetUri },
});
// vite preview's html fallback only answers requests that admit HTML.
const acceptsHtml = {
  condition: {
    or: [
      {
        operationType: "Header",
        key: "Accept",
        operation: "Missing",
        value: "",
      },
      { operationType: "Header", key: "Accept", operation: "Eq", value: "" },
      {
        operationType: "Header",
        key: "Accept",
        operation: "Contains",
        value: "text/html",
      },
      {
        operationType: "Header",
        key: "Accept",
        operation: "Contains",
        value: "*/*",
      },
    ],
  },
};
const fallbackTo = (targetUri: string) => ({
  ...rewriteTo(targetUri),
  ...acceptsHtml,
});
// The 404 a skipped directory rewrite falls to: a rewrite to a path that
// cannot exist, blocking the origin's native directory-index fallthrough.
const blocked = (source: string) => ({
  source,
  ...rewriteTo("/__amplify-404__"),
});

const FILES = [
  "index.html",
  "about.html",
  "nested/index.html",
  "assets/index-DUwU7rsk.js",
  "assets/style-B7Tmva_g.css",
  "robots.txt",
];
const IMMUTABLE = new Set([
  "assets/index-DUwU7rsk.js",
  "assets/style-B7Tmva_g.css",
]);

describe("planRoutes spa", () => {
  const { routes, warnings } = plan({ files: FILES, immutable: IMMUTABLE });

  it("emits exact routes (no grouping), clean URLs and the catch-all, in order", () => {
    expect(warnings).toEqual([]);
    expect(routes).toEqual([
      { source: "^/about\\.html$", target: staticTarget },
      { source: "^/assets/index-DUwU7rsk\\.js$", target: immutableTarget },
      { source: "^/assets/style-B7Tmva_g\\.css$", target: immutableTarget },
      { source: "^/index\\.html$", target: staticTarget },
      { source: "^/nested/index\\.html$", target: staticTarget },
      { source: "^/robots\\.txt$", target: staticTarget },
      { source: "^/about$", ...fallbackTo("/about.html") },
      { source: "^/$", ...fallbackTo("/index.html") },
      blocked("^/$"),
      { source: "^/index$", ...fallbackTo("/index.html") },
      { source: "^/nested/$", ...fallbackTo("/nested/index.html") },
      blocked("^/nested/$"),
      { source: "^/nested/index$", ...fallbackTo("/nested/index.html") },
      { source: "^/favicon\\.ico$", target: staticTarget },
      { source: "^/.*$", ...fallbackTo("/index.html") },
    ]);
  });

  it("matches the vite preview semantics on the platform's matcher", () => {
    const first = (path: string) =>
      routes.find((route) => new RegExp(route.source).test(path));
    expect(first("/about")?.target).toMatchObject({ targetUri: "/about.html" });
    expect(first("/about/")?.target).toMatchObject({
      targetUri: "/index.html",
    });
    expect(first("/index")?.target).toMatchObject({
      targetUri: "/index.html",
    });
    expect(first("/nested")?.target).toMatchObject({
      targetUri: "/index.html",
    });
    expect(first("/nested/")?.target).toMatchObject({
      targetUri: "/nested/index.html",
    });
    expect(first("/nested/index")?.target).toMatchObject({
      targetUri: "/nested/index.html",
    });
    expect(first("/missing")?.target).toMatchObject({
      targetUri: "/index.html",
    });
    expect(first("/missing.png")?.target).toMatchObject({
      targetUri: "/index.html",
    });
    expect(first("/assets/other-Abc123.js")?.target).toMatchObject({
      targetUri: "/index.html",
    });
  });
});

describe("planRoutes mpa and custom", () => {
  it("mpa groups hashed assets and omits the catch-all", () => {
    const { routes } = plan({
      files: FILES,
      immutable: IMMUTABLE,
      appType: "mpa",
    });
    expect(routes).toEqual([
      { source: "^/about\\.html$", target: staticTarget },
      { source: "^/index\\.html$", target: staticTarget },
      { source: "^/nested/index\\.html$", target: staticTarget },
      { source: "^/robots\\.txt$", target: staticTarget },
      { source: "^/about$", ...fallbackTo("/about.html") },
      { source: "^/$", ...fallbackTo("/index.html") },
      blocked("^/$"),
      { source: "^/index$", ...fallbackTo("/index.html") },
      { source: "^/nested/$", ...fallbackTo("/nested/index.html") },
      blocked("^/nested/$"),
      { source: "^/nested/index$", ...fallbackTo("/nested/index.html") },
      // The origin also serves the directory's index at the slashless
      // spelling, so the route carries the index file's policy there.
      { source: "^/nested$", target: staticTarget },
      { source: "^/assets/.*$", target: immutableTarget },
    ]);
  });

  it("keeps a directory index under the grouped prefix on the revalidating policy", () => {
    const files = [
      "index.html",
      "assets/x-Bc123xyz.css",
      "assets/guide/index.html",
    ];
    const immutable = new Set(["assets/x-Bc123xyz.css"]);
    const mpa = plan({ files, immutable, appType: "mpa" }).routes;
    const grouped = mpa.findIndex((r) => r.source === "^/assets/.*$");
    const slashless = mpa.findIndex((r) => r.source === "^/assets/guide$");
    expect(slashless).toBeGreaterThanOrEqual(0);
    expect(slashless).toBeLessThan(grouped);
    expect(mpa[slashless].target).toEqual(staticTarget);
    // mpa's trailing-slash spelling is the clean-URL rewrite, which comes
    // ahead of the group.
    expect(mpa.findIndex((r) => r.source === "^/assets/guide/$")).toBeLessThan(
      grouped,
    );

    const custom = plan({ files, immutable, appType: "custom" }).routes;
    const customGrouped = custom.findIndex((r) => r.source === "^/assets/.*$");
    for (const source of ["^/assets/guide$", "^/assets/guide/$"]) {
      const index = custom.findIndex((r) => r.source === source);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(customGrouped);
      expect(custom[index].target).toEqual(staticTarget);
    }
  });

  it("custom emits file routes plus every directory spelling, no rewrites", () => {
    const { routes } = plan({
      files: FILES,
      immutable: IMMUTABLE,
      appType: "custom",
    });
    // No rewrites and no clean URLs. The origin still resolves directory
    // URLs to their index, so each spelling carries the index's policy.
    expect(routes.map((route) => route.source)).toEqual([
      "^/about\\.html$",
      "^/index\\.html$",
      "^/nested/index\\.html$",
      "^/robots\\.txt$",
      "^/$",
      "^/nested$",
      "^/nested/$",
      "^/assets/.*$",
    ]);
    for (const source of ["^/$", "^/nested$", "^/nested/$"]) {
      expect(routes.find((route) => route.source === source)?.target).toEqual(
        staticTarget,
      );
    }
  });
});

describe("planRoutes base path", () => {
  it("prefixes every route and redirects the out-of-base entry paths", () => {
    const { routes } = plan({
      files: ["index.html", "assets/a-Bc123xyz.js"],
      immutable: new Set(["assets/a-Bc123xyz.js"]),
      base: "/sub/",
    });
    expect(routes).toEqual([
      { source: "^/sub/assets/a-Bc123xyz\\.js$", target: immutableTarget },
      { source: "^/sub/index\\.html$", target: staticTarget },
      { source: "^/sub/$", ...fallbackTo("/sub/index.html") },
      blocked("^/sub/$"),
      { source: "^/sub/index$", ...fallbackTo("/sub/index.html") },
      { source: "^/sub/favicon\\.ico$", target: staticTarget },
      { source: "^/sub/.*$", ...fallbackTo("/sub/index.html") },
      {
        source: "^/$",
        target: { kind: "redirect", statusCode: 302, targetUri: "/sub/" },
      },
      {
        source: "^/index\\.html$",
        target: { kind: "redirect", statusCode: 302, targetUri: "/sub/" },
      },
    ]);
  });

  it("skips the favicon parity route when the build ships one", () => {
    const { routes } = plan({ files: ["index.html", "favicon.ico"] });
    const favicon = routes.filter((route) => route.source.includes("favicon"));
    expect(favicon).toEqual([
      { source: "^/favicon\\.ico$", target: staticTarget },
    ]);
  });

  it("serves a percent-encoded base at the spelling browsers request", () => {
    // normalizeBase decodes `/my%20app/` to `/my app/`. The plan must encode
    // it back to `%20`, never `%2520`.
    const { routes } = plan({
      files: ["index.html"],
      base: "/my app/",
    });
    const index = routes.find(
      (route) => route.source === "^/my%20app/index\\.html$",
    );
    expect(index?.target).toEqual(staticTarget);
    expect(new RegExp(routes[1].source).test("/my%20app/")).toBe(true);
    expect(routes.at(-2)).toEqual({
      source: "^/$",
      target: { kind: "redirect", statusCode: 302, targetUri: "/my%20app/" },
    });
    expect(routes.at(-1)?.source).toBe("^/index\\.html$");
  });
});

describe("planRoutes immutable grouping (mpa/custom)", () => {
  it("exact-routes immutable files outside the assets dir", () => {
    const { routes } = plan({
      files: ["index.html", "js/app-Abc123de.js", "assets/x-Bc123xyz.css"],
      immutable: new Set(["js/app-Abc123de.js", "assets/x-Bc123xyz.css"]),
      appType: "mpa",
    });
    expect(routes).toContainEqual({
      source: "^/js/app-Abc123de\\.js$",
      target: immutableTarget,
    });
    expect(routes).toContainEqual({
      source: "^/assets/.*$",
      target: immutableTarget,
    });
  });

  it("exact-routes everything when no immutable file sits under the assets dir", () => {
    const { routes } = plan({
      files: ["index.html", "js/app-Abc123de.js"],
      immutable: new Set(["js/app-Abc123de.js"]),
      appType: "mpa",
    });
    expect(routes.map((route) => route.source)).not.toContain("^/assets/.*$");
    expect(routes).toContainEqual({
      source: "^/js/app-Abc123de\\.js$",
      target: immutableTarget,
    });
  });

  it("keeps an unhashed file under the assets dir ahead of the prefix route", () => {
    const { routes } = plan({
      files: ["index.html", "assets/copied.png", "assets/x-Bc123xyz.css"],
      immutable: new Set(["assets/x-Bc123xyz.css"]),
      appType: "mpa",
    });
    const exactIndex = routes.findIndex(
      (route) => route.source === "^/assets/copied\\.png$",
    );
    const prefixIndex = routes.findIndex(
      (route) => route.source === "^/assets/.*$",
    );
    expect(exactIndex).toBeGreaterThanOrEqual(0);
    expect(routes[exactIndex].target).toEqual(staticTarget);
    expect(exactIndex).toBeLessThan(prefixIndex);
  });

  it("never groups in spa mode so assets misses reach the catch-all", () => {
    const { routes } = plan({
      files: ["index.html", "assets/x-Bc123xyz.css"],
      immutable: new Set(["assets/x-Bc123xyz.css"]),
    });
    expect(routes.map((route) => route.source)).not.toContain("^/assets/.*$");
    expect(routes).toContainEqual({
      source: "^/assets/x-Bc123xyz\\.css$",
      target: immutableTarget,
    });
  });
});

describe("planRoutes edge cases", () => {
  it("skips the clean URL when a real file owns the name", () => {
    const { routes } = plan({ files: ["index.html", "about.html", "about"] });
    expect(routes.filter((route) => route.source === "^/about$")).toEqual([
      { source: "^/about$", target: staticTarget },
    ]);
  });

  it("warns and skips the catch-all when spa output has no root index.html", () => {
    const { routes, warnings } = plan({ files: ["nested/index.html"] });
    expect(warnings).toHaveLength(1);
    expect(routes.map((route) => route.source)).not.toContain("^/.*$");
  });

  it("warns on a relative base with spa only", () => {
    const relative = plan({ files: ["index.html"], relativeBase: true });
    expect(relative.warnings.join(" ")).toContain("relative base");
    expect(
      plan({ files: ["index.html"], relativeBase: true, appType: "mpa" })
        .warnings,
    ).toEqual([]);
  });

  it("matches both spellings of pchar sub-delims and one canonical spelling otherwise", () => {
    const { routes } = plan({
      files: ["index.html", "logo (1).png", "pub lic.txt", "br[ack].html"],
    });
    const parens = routes.find((route) => route.source.includes("logo")) as {
      source: string;
    };
    const parensRegex = new RegExp(parens.source);
    expect(parensRegex.test("/logo%20(1).png")).toBe(true);
    expect(parensRegex.test("/logo%20%281%29.png")).toBe(true);

    expect(routes).toContainEqual({
      source: "^/pub%20lic\\.txt$",
      target: staticTarget,
    });
    expect(
      routes.find((route) => route.source.includes("br%5Back%5D$")),
    ).toMatchObject({
      target: { kind: "rewrite", targetUri: "/br%5Back%5D.html" },
    });
  });
});

describe("planRoutes with a page-owning server", () => {
  it("plans only asset routes and leaves pages to the compute catch-all", () => {
    const { routes, warnings } = plan({
      files: FILES,
      immutable: IMMUTABLE,
      computeOwnsPages: true,
    });
    expect(warnings).toEqual([]);
    expect(routes).toEqual([
      { source: "^/assets/index-DUwU7rsk\\.js$", target: immutableTarget },
      { source: "^/assets/style-B7Tmva_g\\.css$", target: immutableTarget },
      { source: "^/robots\\.txt$", target: staticTarget },
    ]);
  });
});

describe("planRoutes page-owning server with mpa/custom output", () => {
  it("never groups: exact routes only, so unknown asset paths reach the renderer", () => {
    const { routes } = plan({
      files: FILES,
      immutable: IMMUTABLE,
      appType: "custom",
      computeOwnsPages: true,
    });
    expect(routes).toEqual([
      { source: "^/assets/index-DUwU7rsk\\.js$", target: immutableTarget },
      { source: "^/assets/style-B7Tmva_g\\.css$", target: immutableTarget },
      { source: "^/robots\\.txt$", target: staticTarget },
    ]);
  });

  it("keeps publicDir html static while built html stays the renderer's", () => {
    const { routes } = plan({
      files: [...FILES, "assets/terms.html", "assets/docs/index.html"],
      immutable: IMMUTABLE,
      appType: "custom",
      publicDirFiles: new Set(["assets/terms.html"]),
      computeOwnsPages: true,
    });
    const sources = routes.map((route) => route.source);
    expect(sources).toContain("^/assets/terms\\.html$");
    expect(
      routes.find((route) => route.source === "^/assets/terms\\.html$")!.target,
    ).toEqual(staticTarget);
    expect(sources).not.toContain("^/assets/docs/index\\.html$");
    expect(sources).not.toContain("^/index\\.html$");
    expect(sources.some((source) => source.endsWith("/.*$"))).toBe(false);
  });
});

describe("planRoutes directory-miss target", () => {
  it("rewrites to a name the build cannot serve, renaming on collision", () => {
    const { routes } = plan({
      files: ["index.html", "docs/index.html", "__amplify-404__"],
      immutable: new Set(),
      appType: "mpa",
    });
    const blockers = routes.filter(
      (route) =>
        route.target?.kind === "rewrite" &&
        route.target.targetUri.startsWith("/__amplify-404__") &&
        !route.condition,
    );
    expect(blockers.length).toBeGreaterThan(0);
    for (const route of blockers) {
      expect(route.target).toMatchObject({ targetUri: "/__amplify-404__2" });
    }
  });

  it("also avoids a directory of that name (the origin would serve its index)", () => {
    const { routes } = plan({
      files: ["index.html", "__amplify-404__/index.html"],
      immutable: new Set(),
      appType: "mpa",
    });
    const blocker = routes.find(
      (route) =>
        route.target?.kind === "rewrite" &&
        route.target.targetUri.startsWith("/__amplify-404__") &&
        !route.condition,
    );
    expect(blocker!.target).toMatchObject({ targetUri: "/__amplify-404__2" });
  });
});

describe("planRoutes header rules", () => {
  it("emits headers routes apart from the plan, with * and ** translated", () => {
    const { routes, headersRoutes } = plan({
      files: ["index.html"],
      immutable: new Set(),
      headerRules: [
        {
          path: "/**",
          headers: { "Content-Security-Policy": "frame-ancestors 'none'" },
        },
        { path: "/img/*.png", headers: { "X-Kind": "image" } },
      ],
    });
    expect(headersRoutes).toEqual([
      {
        source: "^/.*$",
        target: { kind: "headers" },
        headers: { "Content-Security-Policy": "frame-ancestors 'none'" },
      },
      {
        source: "^/img/[^/]*\\.png$",
        target: { kind: "headers" },
        headers: { "X-Kind": "image" },
      },
    ]);
    expect(routes.some((route) => route.target?.kind === "headers")).toBe(
      false,
    );
  });

  it("overrides a matching static file's cacheControl, immutable included", () => {
    const { routes, warnings } = plan({
      files: [
        "index.html",
        "runtime-config.json",
        "data.json",
        "assets/app-DUwU7rsk.js",
      ],
      immutable: new Set(["assets/app-DUwU7rsk.js"]),
      headerRules: [
        { path: "/runtime-config.json", cacheControl: "no-store" },
        { path: "/assets/**", cacheControl: "public, max-age=60" },
      ],
    });
    expect(warnings).toEqual([]);
    expect(
      routes.find((route) => route.source === "^/runtime-config\\.json$")!
        .target,
    ).toEqual({ kind: "static", cacheControl: "no-store" });
    expect(
      routes.find((route) => route.source === "^/data\\.json$")!.target,
    ).toEqual(staticTarget);
    expect(
      routes.find((route) => route.source === "^/assets/app-DUwU7rsk\\.js$")!
        .target,
    ).toEqual({ kind: "static", cacheControl: "public, max-age=60" });
  });

  it("pulls an overridden file out of the grouped prefix", () => {
    const { routes } = plan({
      files: ["index.html", "assets/app-DUwU7rsk.js", "assets/lib-B7Tmva8g.js"],
      immutable: new Set(["assets/app-DUwU7rsk.js", "assets/lib-B7Tmva8g.js"]),
      appType: "mpa",
      headerRules: [{ path: "/assets/app-*.js", cacheControl: "no-store" }],
    });
    const sources = routes.map((route) => route.source);
    const appIndex = sources.indexOf("^/assets/app-DUwU7rsk\\.js$");
    const groupIndex = sources.indexOf("^/assets/.*$");
    expect(appIndex).toBeGreaterThanOrEqual(0);
    expect(groupIndex).toBeGreaterThan(appIndex);
    expect(routes[appIndex].target).toEqual({
      kind: "static",
      cacheControl: "no-store",
    });
    expect(sources).not.toContain("^/assets/lib-B7Tmva8g\\.js$");
  });

  it("anchors rules under the configured base", () => {
    const { headersRoutes, warnings } = plan({
      files: ["index.html"],
      immutable: new Set(),
      base: "/shop/",
      headerRules: [
        { path: "/**", headers: { "X-Site": "shop" } },
        { path: "/missing.txt", cacheControl: "no-store" },
      ],
    });
    expect(headersRoutes[0].source).toBe("^/shop/.*$");
    // Unmatched-rule diagnostics live with the manifest writers, which know
    // when the file inventory is complete. The plan itself emits no warning.
    expect(warnings).toEqual([]);
  });

  it("names the rules that match no file, never the shadowed ones", () => {
    const unmatched = unmatchedCacheControlRules(
      [
        { path: "/config.json", cacheControl: "no-store" },
        { path: "/**", cacheControl: "public, max-age=60" },
        { path: "/absent.txt", cacheControl: "no-store" },
        { path: "/**", headers: { "X-Site": "demo" } },
      ],
      "/",
      ["config.json", "index.html"],
    );
    expect(unmatched.map((rule) => rule.path)).toEqual(["/absent.txt"]);
  });

  it("gives overlapping rules one precedence: the last match wins everywhere", () => {
    const rules = [
      { path: "/**", cacheControl: "public, max-age=60" },
      { path: "/config.json", cacheControl: "no-store" },
    ];
    expect(
      effectiveCacheControl(rules, "/", "config.json", DEFAULT_CACHE_CONTROL),
    ).toBe("no-store");
    expect(
      effectiveCacheControl(rules, "/", "other.json", DEFAULT_CACHE_CONTROL),
    ).toBe("public, max-age=60");
    // Reversed declaration order reverses the winner.
    expect(
      effectiveCacheControl(
        [...rules].reverse(),
        "/",
        "config.json",
        DEFAULT_CACHE_CONTROL,
      ),
    ).toBe("public, max-age=60");
  });

  it("matches glob depth and encoded spellings like the served URLs", () => {
    const rules = [{ path: "/docs/**/*.json", cacheControl: "no-store" }];
    expect(effectiveCacheControl(rules, "/", "docs/child.json", "auto")).toBe(
      "no-store",
    );
    expect(
      effectiveCacheControl(rules, "/", "docs/sub/child.json", "auto"),
    ).toBe("no-store");
    expect(effectiveCacheControl(rules, "/", "docs.json", "auto")).toBe("auto");

    // A rule written in its encoded spelling meets the file's decoded name.
    expect(
      effectiveCacheControl(
        [{ path: "/C%2B%2B.txt", cacheControl: "no-store" }],
        "/",
        "C++.txt",
        "auto",
      ),
    ).toBe("no-store");
    expect(
      unmatchedCacheControlRules(
        [{ path: "/C%2B%2B.txt", cacheControl: "no-store" }],
        "/",
        ["C++.txt"],
      ),
    ).toEqual([]);
  });

  it("inherits a cacheControl override on the slashless grouped-directory route", () => {
    const { routes } = plan({
      files: [
        "index.html",
        "assets/guide/index.html",
        "assets/app-DUwU7rsk.js",
      ],
      immutable: new Set(["assets/app-DUwU7rsk.js"]),
      appType: "mpa",
      headerRules: [
        { path: "/assets/guide/index.html", cacheControl: "private, no-store" },
      ],
    });
    const slashless = routes.find(
      (route) => route.source === "^/assets/guide$",
    );
    expect(slashless!.target).toEqual({
      kind: "static",
      cacheControl: "private, no-store",
    });
  });

  it("carries an index override to every directory spelling the origin serves", () => {
    const override = "private, no-store, no-transform";
    const rules = [{ path: "/docs/index.html", cacheControl: override }];
    const files = ["index.html", "docs/index.html"];

    // mpa: the slashless spelling gets its own static route, and the trailing
    // slash rides the directory rewrite into the overridden exact route.
    const mpa = plan({ files, appType: "mpa", headerRules: rules }).routes;
    expect(mpa.find((r) => r.source === "^/docs$")?.target).toEqual({
      kind: "static",
      cacheControl: override,
    });
    expect(
      mpa.find((r) => r.source === "^/docs/index\\.html$")?.target,
    ).toEqual({ kind: "static", cacheControl: override });

    // custom has no rewrites: every spelling (the root included) is routed.
    const custom = plan({
      files,
      appType: "custom",
      headerRules: rules,
    }).routes;
    for (const source of ["^/docs$", "^/docs/$"]) {
      expect(custom.find((r) => r.source === source)?.target).toEqual({
        kind: "static",
        cacheControl: override,
      });
    }
    expect(custom.find((r) => r.source === "^/$")?.target).toEqual(
      staticTarget,
    );
  });

  it("leaves the slashless spelling to a same-named page's clean URL", () => {
    const files = ["index.html", "docs/index.html", "docs.html"];
    const mpa = plan({ files, appType: "mpa" }).routes;
    // docs.html's clean URL owns ^/docs$, as vite preview resolves it.
    expect(
      mpa.filter((r) => r.source === "^/docs$").map((r) => r.target?.kind),
    ).toEqual(["rewrite"]);
  });

  it("treats an encoded star as the literal character, never a wildcard", () => {
    const rules = [
      { path: "/reports/%2A-summary.txt", cacheControl: "no-store" },
    ];
    expect(
      effectiveCacheControl(rules, "/", "reports/*-summary.txt", "auto"),
    ).toBe("no-store");
    expect(
      effectiveCacheControl(rules, "/", "reports/winter-summary.txt", "auto"),
    ).toBe("auto");
    // The raw spelling stays a wildcard.
    expect(
      effectiveCacheControl(
        [{ path: "/reports/*-summary.txt", cacheControl: "no-store" }],
        "/",
        "reports/winter-summary.txt",
        "auto",
      ),
    ).toBe("no-store");
  });
});
