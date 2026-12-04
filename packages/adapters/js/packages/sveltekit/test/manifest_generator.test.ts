import { describe, it, expect } from "vitest";
import type { Builder } from "@sveltejs/kit";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import {
  ManifestGenerator,
  exactPathPattern,
} from "../src/adapter/manifest_generator";
import { collectPublicAssetPaths } from "../src/adapter/static_asset_processor";

/**
 * Manifest routes for files copied from the app's `static/` directory.
 *
 * SvelteKit's `writeClient` copies both the hashed `_app/` build output and the
 * app's `static/` files into the static root. `_app/` has an immutable route, but
 * the `static/` files had none: the catch-all is compute-first and SvelteKit's
 * server answers an unknown path with a 404 (not a miss), so `/robots.txt`,
 * `/favicon.png` and friends were unreachable in a deployment. They now get a
 * static-first route each, ahead of the catch-all.
 */

function fakeBuilder(
  prerendered: string[] = [],
  redirects: Record<string, string> = {},
  assets: string[] = [],
): Builder {
  const pages = new Map(
    prerendered.map((p) => [
      p,
      { file: `${p === "/" ? "index" : p.slice(1)}.html` },
    ]),
  );
  return {
    config: { kit: { paths: { base: "" } } },
    prerendered: {
      // `paths` is pages ∪ assets ∪ redirects, exactly as SvelteKit reports it.
      paths: [...prerendered, ...assets, ...Object.keys(redirects)],
      pages,
      redirects: new Map(
        Object.entries(redirects).map(([p, location]) => [
          p,
          { status: 307, location },
        ]),
      ),
      assets: new Map(assets.map((a) => [a, { type: "application/xml" }])),
    },
  } as unknown as Builder;
}

describe("collectPublicAssetPaths", () => {
  it("keeps static/ files and drops the hashed app directory", () => {
    const files = [
      "_app/immutable/entry/start.abc123.js",
      "_app/version.json",
      "robots.txt",
      "images/sky.png",
      "service-worker.js",
    ];
    expect(collectPublicAssetPaths(files, "_app")).toEqual([
      "/images/sky.png",
      "/robots.txt",
      "/service-worker.js",
    ]);
  });

  it("honors a custom appDir and normalizes separators", () => {
    expect(
      collectPublicAssetPaths(
        ["custom\\immutable\\a.js", "favicon.png", "/leading/slash.txt"],
        "/custom/",
      ),
    ).toEqual(["/favicon.png", "/leading/slash.txt"]);
  });

  it("returns nothing for an app with no static/ files", () => {
    expect(collectPublicAssetPaths(["_app/x.js"], "_app")).toEqual([]);
  });
});

describe("exactPathPattern", () => {
  it("anchors and escapes the path", () => {
    const pattern = exactPathPattern("/robots.txt");
    expect(new RegExp(pattern).test("/robots.txt")).toBe(true);
    expect(new RegExp(pattern).test("/robotsXtxt")).toBe(false);
    expect(new RegExp(pattern).test("/robots.txt/extra")).toBe(false);
    expect(new RegExp(pattern).test("/x/robots.txt")).toBe(false);
  });

  it("escapes regex metacharacters in file names", () => {
    const pattern = exactPathPattern("/a+b (1).png");
    expect(new RegExp(pattern).test("/a+b (1).png")).toBe(true);
    expect(new RegExp(pattern).test("/ab 1.png")).toBe(false);
  });
});

describe("ManifestGenerator public asset routes", () => {
  const gen = new ManifestGenerator("default");

  it("emits a static-first route per public asset, between _app and the catch-all", () => {
    const manifest = gen.generate(fakeBuilder(["/about"]), [
      "/robots.txt",
      "/sky.png",
    ]);
    const sources = manifest.routes.map((r) => r.source);

    expect(sources[0]).toBe("^/_app/.*$");
    expect(sources[sources.length - 1]).toBe("^/.*$");

    const robots = manifest.routes.find((r) =>
      new RegExp(r.source).test("/robots.txt"),
    )!;
    expect(robots.source).not.toBe("^/.*$");
    expect(robots.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
    expect(robots.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });

    // Asset routes come before the prerendered page and the catch-all.
    expect(sources.indexOf(robots.source)).toBeLessThan(
      sources.indexOf("^/about$"),
    );
  });

  it("does not add asset routes when there are no public assets", () => {
    const manifest = gen.generate(fakeBuilder(), []);
    expect(manifest.routes.map((r) => r.source)).toEqual([
      "^/_app/.*$",
      "^/.*$",
    ]);
  });

  it("first-match routing sends an asset to static and an unknown path to compute", () => {
    const manifest = gen.generate(fakeBuilder(), ["/robots.txt"]);
    const firstMatch = (p: string) =>
      manifest.routes.find((r) => new RegExp(r.source).test(p))!;
    expect(firstMatch("/robots.txt").target.kind).toBe("static");
    expect(firstMatch("/nope").target.kind).toBe("compute");
    expect(firstMatch("/_app/immutable/x.js").target.kind).toBe("static");
  });
});

describe("prerendered redirects", () => {
  it("does not turn a redirect the crawler hit into a public static route", () => {
    // A gated /account answered 307 → /login during prerendering. SvelteKit lists
    // it in `prerendered.paths`; it must NOT become a static route, or the edge
    // serves the stub and the auth hook in the compute never runs.
    const manifest = new ManifestGenerator("default").generate(
      fakeBuilder(["/about"], { "/account": "/login?next=%2Faccount" }),
    );
    const files = manifest.routes.filter(
      (r) => r.target.kind === "static" || r.target.kind === "rewrite",
    );
    expect(files.some((r) => new RegExp(r.source).test("/about"))).toBe(true);
    expect(files.some((r) => new RegExp(r.source).test("/account"))).toBe(
      false,
    );
    // …and it falls through to the compute catch-all.
    const match = manifest.routes.find((r) =>
      new RegExp(r.source).test("/account"),
    );
    expect(match?.target).toEqual({ kind: "compute", computeName: "default" });
  });
});

describe("prerendered pages", () => {
  it("rewrites a page URL to the file SvelteKit wrote, with the compute as fallback", () => {
    // `/about` is served from `about.html` and `/faq` from `faq/index.html`: a
    // static target cannot map a URL to a different file, a rewrite can.
    const builder = fakeBuilder(["/about", "/faq"]);
    builder.prerendered.pages.set("/faq", { file: "faq/index.html" });
    const manifest = new ManifestGenerator("default").generate(builder);
    const about = manifest.routes.find((r) => r.source === "^/about$")!;
    expect(about.target).toEqual({
      kind: "rewrite",
      targetUri: "/about.html",
      cacheControl: "public, max-age=3600",
    });
    expect(about.fallback).toEqual({ kind: "compute", computeName: "default" });
    const faq = manifest.routes.find((r) => r.source === "^/faq$")!;
    expect(faq.target).toEqual({
      kind: "rewrite",
      targetUri: "/faq/index.html",
      cacheControl: "public, max-age=3600",
    });
  });
});

describe("prerendered page files", () => {
  /** The first route a path matches, the way the router resolves a rewrite target. */
  function routeFor(routes: RouteConfiguration[], urlPath: string) {
    return routes.find((r) => new RegExp(r.source).test(urlPath));
  }

  it("gives each rewrite target a static route ahead of the compute catch-all", () => {
    // The router resolves a rewrite target against the route table again. If
    // `/about.html` reached the compute catch-all, SvelteKit's server would
    // answer 404: it has no route for a prerendered page.
    const builder = fakeBuilder(["/", "/about", "/faq"]);
    builder.prerendered.pages.set("/faq", { file: "faq/index.html" });
    const { routes } = new ManifestGenerator("default").generate(builder);
    const rewrites = routes.filter((r) => r.target.kind === "rewrite");
    expect(rewrites).toHaveLength(3);
    for (const r of rewrites) {
      const targetUri = (r.target as { targetUri: string }).targetUri;
      expect(routeFor(routes, targetUri)?.target, targetUri).toEqual({
        kind: "static",
        cacheControl: "public, max-age=3600",
      });
    }
    expect(routeFor(routes, "/faq/index.html")?.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("does not add a second route when the file is itself a prerendered path", () => {
    const builder = fakeBuilder(["/about"], {}, ["/about.html"]);
    const { routes } = new ManifestGenerator("default").generate(builder);
    expect(
      routes.filter((r) => new RegExp(r.source).test("/about.html")).length,
    ).toBe(2); // the asset's static route and the compute catch-all
  });
});

describe("prerendered assets (endpoints)", () => {
  it("keeps a static route for a prerendered endpoint such as sitemap.xml", () => {
    // `prerendered.assets` are not pages but were written as real files; they
    // must keep the static route they had before redirect filtering was added.
    const manifest = new ManifestGenerator("default").generate(
      fakeBuilder(["/about"], { "/account": "/login" }, ["/sitemap.xml"]),
    );
    const statics = manifest.routes.filter((r) => r.target.kind === "static");
    expect(statics.some((r) => new RegExp(r.source).test("/sitemap.xml"))).toBe(
      true,
    );
    expect(statics.some((r) => new RegExp(r.source).test("/account"))).toBe(
      false,
    );
  });
});

describe("paths.base", () => {
  it.each(["/app", "/nested/app", "/app.v1", "/_app"])(
    "routes static output under %s while leaving SSR URLs intact",
    (base) => {
      const builder = fakeBuilder(
        [`${base}/about`],
        { [`${base}/account`]: `${base}/login` },
        [`${base}/sitemap.xml`],
      );
      builder.config = {
        kit: { appDir: "_app", paths: { base } },
      } as Builder["config"];
      builder.prerendered.pages.set(`${base}/about`, { file: "about.html" });
      const { routes } = new ManifestGenerator("default").generate(builder, [
        "/robots.txt",
        "/app/robots.txt",
      ]);
      const routeFor = (url: string) =>
        routes.find((r) => new RegExp(r.source).test(url))!;
      expect(routeFor(`${base}/_app/immutable/main.js`).target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=31536000, immutable",
      });
      for (const file of ["/robots.txt", "/app/robots.txt"]) {
        expect(routeFor(`${base}${file}`).target).toEqual({
          kind: "static",
          cacheControl: "public, max-age=0, s-maxage=3600",
        });
      }
      expect(routeFor(`${base}/about`).target).toMatchObject({
        kind: "rewrite",
        targetUri: `${base}/about.html`,
      });
      for (const file of ["about.html", "sitemap.xml"]) {
        expect(routeFor(`${base}/${file}`).target).toMatchObject({
          kind: "static",
          cacheControl: "public, max-age=3600",
        });
      }
      if (base.includes(".")) {
        expect(
          routeFor(`${base.replace(".", "X")}/_app/main.js`).target,
        ).toEqual({
          kind: "compute",
          computeName: "default",
        });
      }
      for (const url of [
        `${base}/ssr`,
        `${base}/account`,
        `${base}-extra/robots.txt`,
        `${base.replace(".", "X")}-extra/_app/main.js`,
        "/robots.txt",
        "/_app/main.js",
      ]) {
        expect(routeFor(url).target, url).toEqual({
          kind: "compute",
          computeName: "default",
        });
      }
    },
  );
});
