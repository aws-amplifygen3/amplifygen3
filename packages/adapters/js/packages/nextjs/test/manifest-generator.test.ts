import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  generateHostingManifest,
  generateStaticExportManifest,
  computeRouteOwnedUrlPaths,
  prerenderDestFilename,
  RSC_ROUTES_BUDGET_BYTES,
  transformConditions,
  transformConditionEntries,
  toFancyRegex,
  toRegex,
  usesBuiltInImageLoader,
  readRoutesManifestHeaders,
  isConditionalHeaderRule,
  flattenHeaders,
} from "../src/manifest-generator.js";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import type {
  BuildContext,
  RouteHas,
  RoutesManifestHeader,
} from "../src/types.js";

vi.mock("@aws-amplifygen3/deployment-manifest/regex", () => ({
  assertValidRegex: (pattern: string) => {
    if (pattern.includes("(?P<") || pattern.includes("(a")) {
      throw new Error(
        `Regex pattern rejected by Amplify's fancy-regex engine: "${pattern}"`,
      );
    }
  },
}));

function createMinimalBuildContext(
  overrides: Partial<BuildContext> = {},
): BuildContext {
  return {
    routing: {
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc: {
        header: "RSC",
        varyHeader: "RSC",
        contentTypeHeader: "text/x-component",
        prefetchHeader: "Next-Router-Prefetch",
        suffixes: {
          static: ".rsc",
          dynamic: ".rsc",
          prefetch: ".prefetch.rsc",
        },
      },
    },
    outputs: {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [],
      staticFiles: [],
    },
    projectDir: "/project",
    repoRoot: "/",
    distDir: "/project/.next",
    config: {},
    nextVersion: "16.2.0",
    buildId: "test-build-id",
    ...overrides,
  };
}

describe("generateHostingManifest", () => {
  it("generates a minimal manifest with static and catch-all routes", () => {
    const ctx = createMinimalBuildContext();
    const manifest = generateHostingManifest(ctx);

    expect(manifest.version).toBe(1);
    expect(manifest.staticAssets).toBe("static");
    expect(manifest.compute["default"]).toEqual({
      runtime: "NodeJs-24.x",
      directory: "compute/default",
      entrypoint: "index.js",
    });

    // First route is always immutable static assets
    expect(manifest.routes[0].source).toBe("^/_next/static/.*$");
    expect(manifest.routes[0].target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=31536000, immutable",
    });
    expect(manifest.routes[0].headers).toEqual({
      "cache-control": "public, max-age=31536000, immutable",
    });

    // Last route is always the catch-all
    const lastRoute = manifest.routes[manifest.routes.length - 1];
    expect(lastRoute.source).toBe("^/.*$");
    expect(lastRoute.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=3600",
    });
    expect(lastRoute.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  describe("compute entrypoint", () => {
    it("declares the compute-root index.js entrypoint for a monorepo app", () => {
      // The compute runtime starts index.js at the artifact root, so a monorepo
      // bundle gets a root shim (see generateCompute) rather than a nested path.
      const ctx = createMinimalBuildContext({
        projectDir: "/repo/apps/web",
        repoRoot: "/repo",
        distDir: "/repo/apps/web/.next",
      });
      expect(generateHostingManifest(ctx).compute["default"]).toEqual({
        runtime: "NodeJs-24.x",
        directory: "compute/default",
        entrypoint: "index.js",
      });
    });

    it("keeps the middleware compute entrypoint at its root", () => {
      const ctx = createMinimalBuildContext({
        projectDir: "/repo/apps/web",
        repoRoot: "/repo",
        distDir: "/repo/apps/web/.next",
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
          middleware: {
            type: "MIDDLEWARE",
            id: "middleware",
            pathname: "/",
            filePath: "/repo/apps/web/.next/server/middleware.js",
            assets: {},
            config: { matchers: [{ sourceRegex: "^/.*$" }] },
          } as any,
        },
      });
      expect(
        generateHostingManifest(ctx).compute["middleware"].entrypoint,
      ).toBe("index.js");
    });
  });

  it("respects basePath in static asset route", () => {
    const ctx = createMinimalBuildContext({ config: { basePath: "/docs" } });
    const manifest = generateHostingManifest(ctx);

    expect(manifest.routes[0].source).toBe("^/docs/_next/static/.*$");
  });

  it("never redirects a server-rendered root / to // with trailingSlash", () => {
    const base = createMinimalBuildContext();
    for (const basePath of ["", "/docs"]) {
      const ctx = createMinimalBuildContext({
        config: { basePath, trailingSlash: true },
        outputs: {
          ...base.outputs,
          appPages: [{ pathname: basePath || "/" } as any],
        },
      });
      const redirects = generateHostingManifest(ctx).routes.filter(
        (r) => r.target.kind === "redirect",
      );
      for (const r of redirects) {
        expect(new RegExp(r.source).test(`${basePath}/`)).toBe(false);
        expect((r.target as { targetUri: string }).targetUri).not.toMatch(
          /\/\/$/,
        );
      }
    }
  });

  it("does not double-prepend basePath for literal-pathname routes", () => {
    // Real Next reports outputs.*.pathname WITH basePath baked in (/docs/faq).
    // The manifest must not prepend basePath again — the served URL is /docs/faq,
    // not /docs/docs/faq.
    const ctx = createMinimalBuildContext({
      config: { basePath: "/docs" },
      outputs: {
        pages: [],
        appPages: [{ pathname: "/docs/faq" } as any],
        pagesApi: [],
        appRoutes: [{ pathname: "/docs/api/health" } as any],
        prerenders: [],
        staticFiles: [],
      },
    });
    const manifest = generateHostingManifest(ctx);
    const sources = manifest.routes.map((r) => r.source);

    // The faq compute route matches /docs/faq (single basePath), never /docs/docs.
    expect(sources.some((s) => /\^\/docs\(\?:\\\/faq\)/.test(s))).toBe(true);
    expect(
      sources.some(
        (s) => s.includes("/docs/docs") || s.includes("docs\\/docs"),
      ),
    ).toBe(false);
    expect(sources.some((s) => s.includes("api\\/health"))).toBe(true);
  });

  it("materializes a prerender rewrite whose targetUri carries basePath exactly once", () => {
    const ctx = createMinimalBuildContext({
      config: { basePath: "/docs" },
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [
          {
            type: "PRERENDER",
            id: "p",
            pathname: "/docs/about",
            parentOutputId: "x",
            groupId: 1,
            config: { renderingMode: "STATIC" },
            fallback: {
              filePath: "/tmp/about.html",
              initialRevalidate: false,
              postponedState: undefined,
            },
          } as any,
        ],
        staticFiles: [],
      },
    });
    const manifest = generateHostingManifest(ctx);
    const rewrite = manifest.routes.find((r) => r.target.kind === "rewrite");

    // Served-from path is /docs/about.html, not /docs/docs/about.html.
    expect((rewrite?.target as any).targetUri).toBe("/docs/about.html");
  });

  it("includes image optimization route when images config is present", () => {
    const ctx = createMinimalBuildContext({
      config: {
        images: {
          deviceSizes: [640, 1080],
          imageSizes: [16, 32],
          domains: ["example.com"],
          formats: ["image/webp"],
        },
      },
    });
    const manifest = generateHostingManifest(ctx);

    const imageRoute = manifest.routes.find((r) =>
      r.source.includes("/_next/image"),
    );
    expect(imageRoute).toBeDefined();
    expect(imageRoute!.target).toEqual({ kind: "imageOptimization" });
    expect(manifest.imageSettings).toBeDefined();
    expect(manifest.imageSettings!.sizes).toEqual([16, 32, 640, 1080]);
    expect(manifest.imageSettings!.domains).toEqual(["example.com"]);
  });

  it("matches the trailing-slash image path when trailingSlash is enabled", () => {
    // Next serves images from `/_next/image/` under trailingSlash, so a
    // `/_next/image$` route never matches.
    const ctx = createMinimalBuildContext({
      config: {
        trailingSlash: true,
        images: { deviceSizes: [640], formats: ["image/webp"] },
      },
    });
    const manifest = generateHostingManifest(ctx);

    const imageRoute = manifest.routes.find(
      (r) => r.target?.kind === "imageOptimization",
    );
    expect(imageRoute).toBeDefined();
    expect(new RegExp(imageRoute!.source).test("/_next/image/")).toBe(true);
  });

  it("matches the image path with basePath and trailingSlash combined", () => {
    const ctx = createMinimalBuildContext({
      config: {
        basePath: "/docs",
        trailingSlash: true,
        images: { deviceSizes: [640], formats: ["image/webp"] },
      },
    });
    const manifest = generateHostingManifest(ctx);

    const imageRoute = manifest.routes.find(
      (r) => r.target?.kind === "imageOptimization",
    );
    expect(new RegExp(imageRoute!.source).test("/docs/_next/image/")).toBe(
      true,
    );
  });

  it.each(["imgix", "cloudinary", "akamai", "custom"])(
    "omits image optimization when a %s loader is configured",
    (loader) => {
      const ctx = createMinimalBuildContext({
        config: {
          images: { loader, path: "https://example.provider.net" },
        },
      });
      const manifest = generateHostingManifest(ctx);

      expect(manifest.imageSettings).toBeUndefined();
      expect(
        manifest.routes.find((r) => r.target?.kind === "imageOptimization"),
      ).toBeUndefined();
    },
  );

  it("omits image optimization when a loaderFile is configured", () => {
    const ctx = createMinimalBuildContext({
      config: {
        images: { loader: "custom", loaderFile: "/app/my-loader.js" },
      },
    });
    const manifest = generateHostingManifest(ctx);

    expect(manifest.imageSettings).toBeUndefined();
    expect(
      manifest.routes.find((r) => r.target?.kind === "imageOptimization"),
    ).toBeUndefined();
  });

  it("keeps image optimization for the default loader", () => {
    const ctx = createMinimalBuildContext({
      config: {
        images: { loader: "default", deviceSizes: [640], formats: [] },
      },
    });
    const manifest = generateHostingManifest(ctx);

    expect(manifest.imageSettings).toBeDefined();
    expect(
      manifest.routes.find((r) => r.target?.kind === "imageOptimization"),
    ).toBeDefined();
  });

  it("does not include imageSettings when images.unoptimized is true", () => {
    const ctx = createMinimalBuildContext({
      config: { images: { unoptimized: true } },
    });
    const manifest = generateHostingManifest(ctx);

    expect(manifest.imageSettings).toBeUndefined();
    const imageRoute = manifest.routes.find((r) =>
      r.source.includes("/_next/image"),
    );
    expect(imageRoute).toBeUndefined();
  });

  it("generates routes for app pages", () => {
    const ctx = createMinimalBuildContext({
      outputs: {
        pages: [],
        appPages: [
          {
            type: "APP_PAGE",
            id: "app-page-about",
            filePath: "/project/.next/server/app/about.js",
            pathname: "/about",
            sourcePage: "/about/page",
            runtime: "nodejs",
            assets: {},
            config: {},
          },
        ],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
      },
    });
    const manifest = generateHostingManifest(ctx);

    const aboutRoute = manifest.routes.find(
      (r) => r.target.kind === "compute" && r.source.includes("about"),
    );
    expect(aboutRoute).toBeDefined();
    expect(aboutRoute!.target).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("generates routes for pages API endpoints", () => {
    const ctx = createMinimalBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [
          {
            type: "PAGES_API",
            id: "api-hello",
            filePath: "/project/.next/server/pages/api/hello.js",
            pathname: "/api/hello",
            sourcePage: "/api/hello",
            runtime: "nodejs",
            assets: {},
            config: {},
          },
        ],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
      },
    });
    const manifest = generateHostingManifest(ctx);

    const apiRoute = manifest.routes.find(
      (r) => r.target.kind === "compute" && r.source.includes("api"),
    );
    expect(apiRoute).toBeDefined();
  });

  it("generates middleware section when middleware is present", () => {
    const ctx = createMinimalBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
        middleware: {
          type: "MIDDLEWARE",
          id: "middleware",
          filePath: "/project/.next/server/middleware.js",
          pathname: "/",
          sourcePage: "/middleware",
          runtime: "edge",
          assets: {},
          config: {
            matchers: [
              {
                source: "/dashboard/:path*",
                sourceRegex: "^/dashboard(?:/.*)?$",
                has: undefined,
                missing: undefined,
              },
            ],
          },
        },
      },
    });
    const manifest = generateHostingManifest(ctx);

    expect(manifest.middleware).toBeDefined();
    expect(manifest.middleware!.preCache.computeName).toBe("middleware");
    expect(manifest.compute["middleware"]).toEqual({
      runtime: "NodeJs-24.x",
      directory: "compute/middleware",
      entrypoint: "index.js",
    });
  });

  it("emits one missing entry per condition so each cookie is negated on its own", () => {
    const ctx = createMinimalBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
        middleware: {
          type: "MIDDLEWARE",
          id: "middleware",
          filePath: "/project/.next/server/middleware.js",
          pathname: "/",
          sourcePage: "/middleware",
          runtime: "edge",
          assets: {},
          config: {
            matchers: [
              {
                source: "/dashboard/:path*",
                sourceRegex: "^/dashboard(?:/.*)?$",
                has: [
                  { type: "cookie", key: "a", value: "1" },
                  { type: "cookie", key: "b", value: "2" },
                ],
                missing: [
                  { type: "cookie", key: "a", value: "1" },
                  { type: "cookie", key: "b", value: "2" },
                  { type: "cookie", key: "c", value: ".+" },
                ],
              },
            ],
          },
        },
      },
    });
    const statement =
      generateHostingManifest(ctx).middleware!.preCache.matcher[0];

    expect(statement.has).toHaveLength(2);
    expect(statement.missing).toHaveLength(3);
    const cookiePattern = (index: number) =>
      statement.missing![index].headers!["^cookie$"];
    expect(new RegExp(cookiePattern(0)).test("a=1")).toBe(true);
    expect(new RegExp(cookiePattern(0)).test("a=2")).toBe(false);
    expect(new RegExp(cookiePattern(1)).test("b=2")).toBe(true);
    expect(cookiePattern(2)).toBe("(?!)");
  });

  it("keeps Next's trailing-slash redirects as edge rules with basePath + trailingSlash", () => {
    // Verbatim from a Next 16.4 build with basePath "/docs" and trailingSlash:
    // true. These run at the edge; the compute's copies are removed separately
    // (stripTrailingSlashRedirectsFromCompute), so /docs must still reach /docs/.
    const base = createMinimalBuildContext();
    const ctx = createMinimalBuildContext({
      config: { basePath: "/docs", trailingSlash: true },
      routing: {
        ...base.routing,
        beforeMiddleware: [
          {
            source: "/docs",
            sourceRegex: "^\\/docs$",
            headers: { Location: "/docs/" },
            status: 308,
            priority: true,
          },
          {
            source: "/:notfile((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/\\.]+)",
            sourceRegex:
              "^(?:\\/((?!\\.well-known(?:\\/.*)?)(?:[^/]+\\/)*[^/\\.]+))$",
            headers: { Location: "/$1/" },
            status: 308,
            priority: true,
          },
        ],
      },
    });
    const manifest = generateHostingManifest(ctx);

    const redirectFor = (path: string) =>
      manifest.routes.find(
        (r) => r.target.kind === "redirect" && new RegExp(r.source).test(path),
      )?.target;
    expect(redirectFor("/docs")).toMatchObject({
      statusCode: 308,
      targetUri: "/docs/",
    });
    expect(redirectFor("/docs/about")).toMatchObject({
      statusCode: 308,
      targetUri: "/$1/",
    });
  });

  it("converts beforeMiddleware redirects to redirect routes", () => {
    const ctx = createMinimalBuildContext({
      routing: {
        beforeMiddleware: [
          {
            sourceRegex: "^/old-path$",
            destination: "/new-path",
            status: 301,
          },
        ],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc: {
          header: "RSC",
          varyHeader: "RSC",
          contentTypeHeader: "text/x-component",
          prefetchHeader: "Next-Router-Prefetch",
          suffixes: {
            static: ".rsc",
            dynamic: ".rsc",
            prefetch: ".prefetch.rsc",
          },
        },
      },
    });
    const manifest = generateHostingManifest(ctx);

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source === "^/old-path$",
    );
    expect(redirect).toBeDefined();
    expect(redirect!.target).toEqual({
      kind: "redirect",
      statusCode: 301,
      targetUri: "/new-path",
    });
    // Unconditioned: keeps the static fallback.
    expect(redirect!.fallback).toEqual({ kind: "static" });
  });

  it("resolves redirect target from headers.Location when destination is missing", () => {
    const ctx = createMinimalBuildContext({
      routing: {
        beforeMiddleware: [
          {
            source: "/:notfile((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/\\.]+)",
            sourceRegex:
              "^(?:\\/((?!\\.well-known(?:\\/.*)?)(?:[^/]+\\/)*[^/\\.]+))$",
            headers: { Location: "/$1/" },
            status: 308,
          },
        ],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc: {
          header: "RSC",
          varyHeader: "RSC",
          contentTypeHeader: "text/x-component",
          prefetchHeader: "Next-Router-Prefetch",
          suffixes: {
            static: ".rsc",
            dynamic: ".rsc",
            prefetch: ".prefetch.rsc",
          },
        },
      },
    });
    const manifest = generateHostingManifest(ctx);

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("well-known"),
    );
    expect(redirect).toBeDefined();
    expect(redirect!.target).toEqual({
      kind: "redirect",
      statusCode: 308,
      targetUri: "/$1/",
    });
  });

  it("resolves redirect target from headers.Location for strip-trailing-slash rule", () => {
    const ctx = createMinimalBuildContext({
      routing: {
        beforeMiddleware: [
          {
            source: "/:file((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/]+\\.\\w+)/",
            sourceRegex:
              "^(?:\\/((?!\\.well-known(?:\\/.*)?)(?:[^/]+\\/)*[^/]+\\.\\w+))\\/$",
            headers: { Location: "/$1" },
            status: 308,
            missing: [{ type: "header", key: "x-nextjs-data" }],
          },
        ],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc: {
          header: "RSC",
          varyHeader: "RSC",
          contentTypeHeader: "text/x-component",
          prefetchHeader: "Next-Router-Prefetch",
          suffixes: {
            static: ".rsc",
            dynamic: ".rsc",
            prefetch: ".prefetch.rsc",
          },
        },
      },
    });
    const manifest = generateHostingManifest(ctx);

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("\\w+"),
    );
    expect(redirect).toBeDefined();
    expect(redirect!.target).toEqual({
      kind: "redirect",
      statusCode: 308,
      targetUri: "/$1",
    });
    // Should also have condition from the missing header
    expect(redirect!.condition).toBeDefined();
    // A conditioned route has no fallback: it serves only its own target, and
    // an unmet condition skips it.
    expect(redirect!.fallback).toBeUndefined();
  });

  it("falls back to / when neither destination nor headers.Location is present", () => {
    const ctx = createMinimalBuildContext({
      routing: {
        beforeMiddleware: [
          {
            sourceRegex: "^/some-path$",
            status: 301,
          },
        ],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc: {
          header: "RSC",
          varyHeader: "RSC",
          contentTypeHeader: "text/x-component",
          prefetchHeader: "Next-Router-Prefetch",
          suffixes: {
            static: ".rsc",
            dynamic: ".rsc",
            prefetch: ".prefetch.rsc",
          },
        },
      },
    });
    const manifest = generateHostingManifest(ctx);

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source === "^/some-path$",
    );
    expect(redirect).toBeDefined();
    expect(redirect!.target).toEqual({
      kind: "redirect",
      statusCode: 301,
      targetUri: "/",
    });
  });

  it("generates prerendered page routes as rewrites with cache control", () => {
    const ctx = createMinimalBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [
          {
            type: "PRERENDER",
            id: "prerender-about",
            pathname: "/about",
            parentOutputId: "app-page-about",
            groupId: 1,
            config: {
              renderingMode: "STATIC",
            },
            fallback: {
              filePath: "/project/.next/server/app/about.html",
              initialRevalidate: false,
              postponedState: undefined,
            },
          },
        ],
        staticFiles: [],
      },
    });
    const manifest = generateHostingManifest(ctx);

    const rewriteRoute = manifest.routes.find(
      (r) => r.target.kind === "rewrite",
    );
    expect(rewriteRoute).toBeDefined();
    expect(rewriteRoute!.methods).toEqual(["GET", "HEAD"]);
    expect(rewriteRoute!.target).toMatchObject({
      kind: "rewrite",
      targetUri: "/about.html",
      cacheControl: "public, max-age=3600",
    });
    expect(rewriteRoute!.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });

    const rewriteIdx = manifest.routes.indexOf(rewriteRoute!);
    const postRoute = manifest.routes[rewriteIdx + 1];
    expect(postRoute).toBeDefined();
    expect(postRoute.source).toBe(rewriteRoute!.source);
    expect(postRoute.methods).toEqual(["POST"]);
    expect(postRoute.target).toEqual({
      kind: "compute",
      computeName: "default",
    });
    expect(postRoute.fallback).toBeUndefined();
  });

  describe("prerender artifact routes", () => {
    function staticPrerender(pathname: string, contentType?: string) {
      return {
        type: "PRERENDER" as const,
        id: `prerender-${pathname}`,
        pathname,
        parentOutputId: "app-page",
        groupId: 1,
        config: { renderingMode: "STATIC" as const },
        fallback: {
          filePath: `/project/.next/server/app${pathname}.html`,
          initialRevalidate: false as const,
          postponedState: undefined,
          ...(contentType !== undefined
            ? { initialHeaders: { "content-type": contentType } }
            : {}),
        },
      };
    }

    function artifactRoutes(
      prerenders: ReturnType<typeof staticPrerender>[],
      config: Partial<BuildContext["config"]> = {},
    ) {
      const base = createMinimalBuildContext();
      const manifest = generateHostingManifest({
        ...base,
        config: { ...base.config, ...config },
        outputs: { ...base.outputs, prerenders },
      });
      return manifest.routes.filter(
        (r) =>
          r.target.kind === "compute" &&
          r.methods === undefined &&
          r.source.startsWith("^") &&
          r.source.includes("(?:") &&
          r.source.endsWith(")/?$"),
      );
    }

    it("sends the page file's own URL to the compute", () => {
      const routes = artifactRoutes([staticPrerender("/about", "text/html")]);

      expect(routes.map((r) => r.source)).toEqual([
        "^/(?!_next/).+\\.(?:html)/?$",
      ]);
      const re = new RegExp(routes[0].source);
      expect(re.test("/about.html")).toBe(true);
      expect(re.test("/about.html/")).toBe(true);
      expect(re.test("/about")).toBe(false);
      expect(re.test("/_next/static/chunks/a.html")).toBe(false);
      expect(routes[0].target).toEqual({
        kind: "compute",
        computeName: "default",
      });
    });

    it("sends the RSC payload file's own URL to the compute", () => {
      const routes = artifactRoutes([
        staticPrerender("/about", "text/html"),
        staticPrerender("/about.rsc", "text/x-component"),
      ]);

      expect(routes.map((r) => r.source)).toEqual([
        "^/(?!_next/).+\\.(?:html)/?$",
      ]);
      expect(new RegExp(routes[0].source).test("/about.rsc.html")).toBe(true);
    });

    it("keeps the artifact URL under basePath", () => {
      const routes = artifactRoutes(
        [staticPrerender("/docs/about", "text/html")],
        {
          basePath: "/docs",
        },
      );

      expect(routes.map((r) => r.source)).toEqual([
        "^/docs/(?!_next/).+\\.(?:html)/?$",
      ]);
      const re = new RegExp(routes[0].source);
      expect(re.test("/docs/about.html")).toBe(true);
      expect(re.test("/docs/_next/static/chunks/a.html")).toBe(false);
    });

    it("leaves a file that is served at its own URL alone", () => {
      const routes = artifactRoutes([
        staticPrerender("/robots.txt", "text/plain"),
      ]);

      expect(routes).toEqual([]);
    });

    it("keeps the root page and an index page in separate files", () => {
      const routes = artifactRoutes([
        staticPrerender("/", "text/html"),
        staticPrerender("/index", "text/html"),
      ]);

      expect(routes.map((r) => r.source)).toEqual([
        "^/(?!_next/).+\\.(?:html)/?$",
      ]);
      const re = new RegExp(routes[0].source);
      expect(re.test("/index.html")).toBe(true);
      expect(re.test("/index/index.html")).toBe(true);
    });

    it("points the root page and an index page at separate files", () => {
      const base = createMinimalBuildContext();
      const manifest = generateHostingManifest({
        ...base,
        outputs: {
          ...base.outputs,
          prerenders: [
            staticPrerender("/", "text/html"),
            staticPrerender("/index", "text/html"),
          ],
        },
      });
      const targets = manifest.routes
        .filter((r) => r.target.kind === "rewrite")
        .map((r) => (r.target as { targetUri: string }).targetUri);

      expect(targets).toEqual(["/index.html", "/index/index.html"]);
    });

    it("sends a segment payload that has a written file to the compute", () => {
      const segment = staticPrerender(
        "/about.segments/_tree.segment.rsc",
        "text/x-component",
      );

      const routes = artifactRoutes([segment]);

      expect(routes.map((r) => r.source)).toEqual([
        "^/(?!_next/).+\\.(?:html)/?$",
      ]);
      expect(
        new RegExp(routes[0].source).test(
          "/about.segments/_tree.segment.rsc.html",
        ),
      ).toBe(true);
    });

    it("ignores prerenders that are not fully static", () => {
      const partial = {
        ...staticPrerender("/about", "text/html"),
        config: { renderingMode: "PARTIALLY_STATIC" as const },
      };

      expect(artifactRoutes([partial])).toEqual([]);
    });

    it("skips a prerender that has no written file", () => {
      const withoutFile = {
        ...staticPrerender(
          "/about.segments/_tree.segment.rsc",
          "text/x-component",
        ),
        fallback: {
          initialRevalidate: false as const,
          postponedState: undefined,
          initialHeaders: { "content-type": "text/x-component" },
        },
      };

      expect(artifactRoutes([withoutFile])).toEqual([]);
    });

    it("uses one route however many pages there are", () => {
      const prerenders = Array.from({ length: 2000 }, (_, i) =>
        staticPrerender(`/docs/getting-started-guide-page-${i}`, "text/html"),
      );

      const routes = artifactRoutes(prerenders);

      expect(routes).toHaveLength(1);
      expect(
        new RegExp(routes[0].source).test(
          "/docs/getting-started-guide-page-1999.html",
        ),
      ).toBe(true);
    });

    it("lists only the extensions of files the build writes", () => {
      const routes = artifactRoutes([
        staticPrerender("/about", "text/html"),
        staticPrerender("/opengraph-image", "image/png"),
        staticPrerender("/feed.xml", "application/xml"),
      ]);

      expect(routes.map((r) => r.source)).toEqual([
        "^/(?!_next/).+\\.(?:html|png)/?$",
      ]);
    });

    it("gives every prerender rewrite that targets a file a compute fallback", () => {
      const base = createMinimalBuildContext();
      const manifest = generateHostingManifest({
        ...base,
        outputs: {
          ...base.outputs,
          prerenders: [
            staticPrerender("/", "text/html"),
            staticPrerender("/about", "text/html"),
          ],
        },
      });
      const rewrites = manifest.routes.filter(
        (r) => r.target.kind === "rewrite",
      );

      expect(
        rewrites.map((r) => (r.target as { targetUri: string }).targetUri),
      ).toEqual(["/index.html", "/about.html"]);
      for (const rewrite of rewrites) {
        expect(rewrite.fallback).toEqual({
          kind: "compute",
          computeName: "default",
        });
      }
    });

    // The router rejects a pattern whose compiled program passes 64 KiB, which a list of
    // about 30 long file names already does, so the route must not grow with the pages.
    it("keeps one short pattern however long the file names are", () => {
      const prerenders = Array.from({ length: 120 }, (_, i) =>
        staticPrerender(`/${"long-segment-".repeat(8)}${i}`, "text/html"),
      );

      const routes = artifactRoutes(prerenders);

      expect(routes).toHaveLength(1);
      expect(routes[0].source.length).toBeLessThan(100);
    });

    it("places the route after the page routes and just before the static catch-all", () => {
      const base = createMinimalBuildContext();
      const manifest = generateHostingManifest({
        ...base,
        outputs: {
          ...base.outputs,
          prerenders: [staticPrerender("/about", "text/html")],
        },
      });
      const denyIndex = manifest.routes.findIndex(
        (r) => r.source === "^/(?!_next/).+\\.(?:html)/?$",
      );
      const catchAllIndex = manifest.routes.findIndex(
        (r) => r.source === "^/.*$",
      );
      const pageIndex = manifest.routes.findIndex(
        (r) =>
          r.target.kind === "rewrite" &&
          (r.target as { targetUri: string }).targetUri === "/about.html",
      );

      expect(denyIndex).toBeGreaterThan(pageIndex);
      expect(denyIndex).toBe(catchAllIndex - 1);
    });
  });

  it("skips partially static prerenders", () => {
    const ctx = createMinimalBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [
          {
            type: "PRERENDER",
            id: "prerender-partial",
            pathname: "/partial",
            parentOutputId: "app-page-partial",
            groupId: 1,
            config: {
              renderingMode: "PARTIALLY_STATIC",
            },
            fallback: {
              filePath: "/project/.next/server/app/partial.html",
              initialRevalidate: false,
              postponedState: undefined,
            },
          },
        ],
        staticFiles: [],
      },
    });
    const manifest = generateHostingManifest(ctx);

    const rewriteRoute = manifest.routes.find(
      (r) => r.target.kind === "rewrite",
    );
    expect(rewriteRoute).toBeUndefined();
  });

  it("does not loop the slash redirect onto its own target when trailingSlash is true", () => {
    const ctx = createMinimalBuildContext({
      config: { trailingSlash: true },
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [
          {
            type: "PRERENDER",
            id: "prerender-en",
            pathname: "/en",
            parentOutputId: "app-page-en",
            groupId: 1,
            config: { renderingMode: "STATIC" },
            fallback: {
              filePath: "/project/.next/server/app/en.html",
              initialRevalidate: false,
              postponedState: undefined,
            },
          },
        ],
        staticFiles: [],
      },
    });
    const manifest = generateHostingManifest(ctx);

    const slashRedirect = manifest.routes.find(
      (r) =>
        r.target.kind === "redirect" &&
        r.target.targetUri === "/en/" &&
        r.target.statusCode === 308,
    );
    expect(slashRedirect).toBeDefined();

    const sourceRegex = new RegExp(slashRedirect!.source);
    // The redirect source should match the non-slashed form...
    expect(sourceRegex.test("/en")).toBe(true);
    // ...but NOT the slashed target — otherwise the redirect would loop.
    expect(sourceRegex.test("/en/")).toBe(false);
  });
});

describe("transformConditions", () => {
  const search = (pattern: string, text: string) =>
    pattern.startsWith("(?i)")
      ? new RegExp(pattern.slice(4), "i").test(text)
      : new RegExp(pattern).test(text);

  it("lowercases and anchors header names so the router's lowercase names match", () => {
    const result = transformConditions([
      { type: "header", key: "X-Custom", value: "foo" },
    ]);

    expect(result.headers).toEqual({ "^x-custom$": "^foo$" });
    expect(result.query).toBeUndefined();
  });

  it("maps header without value to an anchored non-empty pattern", () => {
    const result = transformConditions([{ type: "header", key: "x-present" }]);
    const pattern = result.headers!["^x-present$"];

    expect(search(pattern, "1")).toBe(true);
    expect(search(pattern, "")).toBe(false);
  });

  it("anchors query keys and values", () => {
    const result = transformConditions([
      { type: "query", key: "mw", value: "1" },
    ]);

    expect(result.query).toEqual({ "^mw$": "^1$" });
    expect(search(result.query!["^mw$"], "1")).toBe(true);
    expect(search(result.query!["^mw$"], "1 ")).toBe(false);
  });

  it.each([
    { name: "same header prefix", value: "v(\\d+)", ok: "v12", bad: "v12x" },
    {
      name: "repeated header value",
      value: "open",
      ok: "open",
      bad: "open, open",
    },
    { name: "alternation", value: "a|b", ok: "b", bad: "bc" },
  ])("anchors header value: $name", ({ value, ok, bad }) => {
    const result = transformConditions([
      { type: "header", key: "x-ver", value },
    ]);
    const pattern = result.headers!["^x-ver$"];

    expect(search(pattern, ok)).toBe(true);
    expect(search(pattern, bad)).toBe(false);
    expect(() => toFancyRegex(pattern)).not.toThrow();
  });

  it("anchors the implicit x-prerender-revalidate missing rule", () => {
    const result = transformConditions([
      { type: "header", key: "x-prerender-revalidate", value: "abc123" },
    ]);
    const pattern = result.headers!["^x-prerender-revalidate$"];

    expect(search(pattern, "abc123")).toBe(true);
    expect(search(pattern, "abc1234")).toBe(false);
  });

  it("matches the Cookie header under its lowercase name", () => {
    const result = transformConditions([{ type: "cookie", key: "mwgate" }]);

    expect(Object.keys(result.headers!)).toEqual(["^cookie$"]);
    expect(search("^cookie$", "cookie")).toBe(true);
    expect(search("^cookie$", "Cookie")).toBe(false);
  });

  describe("cookie value", () => {
    const cookieMatches = (value: string | undefined, header: string) => {
      const result = transformConditions([
        { type: "cookie", key: "mwval", value },
      ]);
      const pattern = result.headers!["^cookie$"];
      expect(() => toFancyRegex(pattern)).not.toThrow();
      return search(pattern, header);
    };

    it.each([
      { name: "plain", header: "mwval=open", expected: true },
      {
        name: "among other cookies",
        header: "a=1; mwval=open; b=2",
        expected: true,
      },
      { name: "percent-encoded", header: "mwval=%6Fpen", expected: true },
      {
        name: "percent-encoded lowercase hex",
        header: "mwval=%6fpen",
        expected: true,
      },
      { name: "quoted", header: 'mwval="open"', expected: true },
      { name: "longer value", header: "mwval=opened", expected: false },
      {
        name: "prefix of a longer value",
        header: "mwval=ope",
        expected: false,
      },
      { name: "different value", header: "mwval=closed", expected: false },
      { name: "name suffix", header: "xmwval=open", expected: false },
      {
        name: "other cookie holds the value",
        header: "other=mwval=open",
        expected: false,
      },
    ])("literal value: $name", ({ header, expected }) => {
      expect(cookieMatches("open", header)).toBe(expected);
    });

    it("accepts any non-empty value without a value condition", () => {
      const result = transformConditions([{ type: "cookie", key: "mwgate" }]);
      expect(search(result.headers!["^cookie$"], "mwgate=yes")).toBe(true);
      expect(search(result.headers!["^cookie$"], "mwgate=")).toBe(false);
    });

    it("emits presence-only for a regex value so percent-encoded spellings still run middleware", () => {
      expect(cookieMatches("admin|owner", "mwval=%61dmin")).toBe(true);
      expect(cookieMatches("admin|owner", "mwval=zzz")).toBe(true);
      expect(cookieMatches("admin|owner", "other=1")).toBe(false);
    });

    it("does not read other cookies for a regex value", () => {
      expect(cookieMatches(".+", "other=1; mwv=2")).toBe(false);
    });

    it("cannot express first-duplicate-wins", () => {
      expect(cookieMatches("open", "mwval=closed; mwval=open")).toBe(true);
    });
  });

  it("rejects two conditions that land on the same cookie header key", () => {
    expect(() =>
      transformConditions([
        { type: "cookie", key: "a", value: "1" },
        { type: "cookie", key: "b", value: "2" },
      ]),
    ).toThrow(/Conflicting conditions/);
    expect(() =>
      transformConditions([
        { type: "header", key: "Cookie", value: ".*a=1.*" },
        { type: "cookie", key: "b", value: "2" },
      ]),
    ).toThrow(/Conflicting conditions/);
  });

  it("emits one entry per condition", () => {
    const entries = transformConditionEntries([
      { type: "header", key: "Cookie", value: ".*a=1.*" },
      { type: "cookie", key: "b", value: "2" },
      { type: "cookie", key: "c", value: "3" },
    ]);

    expect(entries).toHaveLength(3);
    expect(entries.every((e) => "^cookie$" in e.headers!)).toBe(true);
  });

  it("maps host condition to anchored host header", () => {
    const result = transformConditions([
      { type: "host", key: "host", value: "example.com" },
    ]);

    expect(result.headers).toEqual({
      "^host$": "(?i)^example.com(?::\\d+)?$",
    });
  });

  it.each([
    { name: "bare host", host: "example.com", expected: true },
    { name: "host with port", host: "example.com:3000", expected: true },
    { name: "longer host", host: "example.com.evil.test", expected: false },
    { name: "non-numeric port", host: "example.com:abc", expected: false },
  ])("host condition accepts a port: $name", ({ host, expected }) => {
    const result = transformConditions([
      { type: "host", key: "host", value: "example.com" },
    ]);

    expect(search(result.headers!["^host$"], host)).toBe(expected);
  });

  it.each([
    {
      name: "header",
      condition: { type: "header", key: "x-a", value: "(a" },
    },
    {
      name: "query",
      condition: { type: "query", key: "q", value: "(a" },
    },
  ] as const)(
    "rejects a $name value the router engine cannot compile",
    ({ condition }) => {
      expect(() => transformConditions([condition])).toThrow(
        /Regex pattern rejected/,
      );
    },
  );

  it("escapes special regex characters in cookie names", () => {
    const result = transformConditions([
      { type: "cookie", key: "my.cookie", value: "val" },
    ]);
    const pattern = result.headers!["^cookie$"];

    expect(search(pattern, "my.cookie=val")).toBe(true);
    expect(search(pattern, "myXcookie=val")).toBe(false);
  });

  it("combines header and query conditions", () => {
    const result = transformConditions([
      { type: "header", key: "x-auth", value: "bearer" },
      { type: "query", key: "debug", value: "true" },
    ]);

    expect(result.headers).toEqual({ "^x-auth$": "^bearer$" });
    expect(result.query).toEqual({ "^debug$": "^true$" });
  });
});

describe("toFancyRegex", () => {
  it("returns the regex if valid", () => {
    expect(toFancyRegex("^/test/.*$")).toBe("^/test/.*$");
  });

  it("throws for regexes rejected by the engine", () => {
    expect(() => toFancyRegex("(?P<name>abc)")).toThrow(
      /Regex pattern rejected/,
    );
  });
});

describe("toRegex", () => {
  it("converts a simple static path", () => {
    const result = toRegex("/about");
    expect(result).toMatch(/about/);
    expect(result.startsWith("^")).toBe(true);
  });

  it("converts a single dynamic segment", () => {
    const result = toRegex("/blog/[slug]");
    expect(result).toMatch(/blog/);
    // Should have a capture group pattern for the dynamic segment
    expect(result).not.toContain("[slug]");
  });

  it("converts a catch-all segment", () => {
    const result = toRegex("/docs/[...path]");
    expect(result).toMatch(/docs/);
    expect(result).not.toContain("[...path]");
  });

  it("converts an optional catch-all segment", () => {
    const result = toRegex("/shop/[[...slug]]");
    expect(result).toMatch(/shop/);
    expect(result).not.toContain("[[...slug]]");
  });
});

describe("generateStaticExportManifest", () => {
  function ctx(config: Record<string, any> = {}) {
    return {
      routing: {} as any,
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
      },
      projectDir: "/p",
      repoRoot: "/",
      distDir: "/p/.next",
      config: { output: "export", ...config },
      nextVersion: "16.2.0",
      buildId: "b",
    } as any;
  }

  it("emits a compute-less, all-static manifest that validates", () => {
    const manifest = generateStaticExportManifest(ctx());

    expect(manifest.compute).toEqual({});
    expect(manifest.staticAssets).toBe("static");
    // No route targets or falls back to compute.
    for (const r of manifest.routes) {
      expect(r.target?.kind).not.toBe("compute");
      expect(r.fallback?.kind).not.toBe("compute");
    }
    // Immutable _next/static route + a catch-all static route.
    expect(manifest.routes[0].source).toBe("^/_next/static/.*$");
    expect(manifest.routes[manifest.routes.length - 1].source).toBe("^/.*$");
    // Schema-valid.
    expect(() => validateHostingManifest(manifest)).not.toThrow();
  });

  it("carries basePath in the _next/static route", () => {
    const manifest = generateStaticExportManifest(ctx({ basePath: "/docs" }));
    expect(manifest.routes[0].source).toBe("^/docs/_next/static/.*$");
  });

  it("does not advertise image optimization (no server to optimize)", () => {
    const manifest = generateStaticExportManifest(
      ctx({ images: { deviceSizes: [640], formats: ["image/webp"] } }),
    );
    expect(manifest.imageSettings).toBeUndefined();
    expect(manifest.routes.some((r) => r.source.includes("/_next/image"))).toBe(
      false,
    );
  });
});

describe("computeRouteOwnedUrlPaths", () => {
  // distDir points nowhere, so hasUserCacheTags reads no .meta files and every
  // otherwise-static prerender counts as fully static (owned).
  const distDir = "/nonexistent/.next";

  it("claims literal pathnames from prerenders, app pages/routes, pages, and API", () => {
    const owned = computeRouteOwnedUrlPaths(
      {
        pages: [{ pathname: "/legacy" } as any],
        appPages: [{ pathname: "/about" } as any],
        pagesApi: [{ pathname: "/api/legacy" } as any],
        appRoutes: [{ pathname: "/api/health" } as any],
        prerenders: [
          {
            type: "PRERENDER",
            id: "p1",
            pathname: "/blog",
            parentOutputId: "x",
            groupId: 1,
            config: { renderingMode: "STATIC" },
            fallback: {
              filePath: "/tmp/blog.html",
              initialRevalidate: false,
              postponedState: undefined,
            },
          } as any,
        ],
        staticFiles: [],
      },
      distDir,
    );

    expect([...owned].sort()).toEqual([
      "/about",
      "/api/health",
      "/api/legacy",
      "/blog",
      "/legacy",
    ]);
  });

  it("strips the .rsc suffix from app page pathnames when claiming", () => {
    const owned = computeRouteOwnedUrlPaths(
      {
        pages: [],
        appPages: [{ pathname: "/about.rsc" } as any],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
      },
      distDir,
    );

    expect(owned.has("/about")).toBe(true);
    expect(owned.has("/about.rsc")).toBe(false);
  });

  it("excludes dynamic and internal pathnames", () => {
    const owned = computeRouteOwnedUrlPaths(
      {
        pages: [],
        appPages: [
          { pathname: "/blog/[slug]" } as any,
          { pathname: "/_not-found" } as any,
        ],
        pagesApi: [],
        // A raw .rsc/.segments appRoute pathname (not .rsc-stripped like
        // appPages) is dropped by isRscOrSegmentPath.
        appRoutes: [{ pathname: "/thing.segments/data" } as any],
        prerenders: [],
        staticFiles: [],
      },
      distDir,
    );

    expect(owned.size).toBe(0);
  });

  it("strips basePath so owned paths are basePath-relative", () => {
    // Under basePath, outputs pathnames carry it baked in (/docs/about). The
    // returned set must be basePath-relative (/about) to match how public assets
    // are keyed, and the internal-route filter must still catch /docs/_not-found.
    const owned = computeRouteOwnedUrlPaths(
      {
        pages: [],
        appPages: [
          { pathname: "/docs/about.rsc" } as any,
          { pathname: "/docs/about" } as any,
          { pathname: "/docs/_not-found" } as any,
        ],
        pagesApi: [],
        appRoutes: [{ pathname: "/docs/api/health" } as any],
        prerenders: [],
        staticFiles: [],
      },
      distDir,
      "/docs",
    );

    expect(owned.has("/about")).toBe(true);
    expect(owned.has("/api/health")).toBe(true);
    // basePath-carrying and internal paths must NOT appear.
    expect(owned.has("/docs/about")).toBe(false);
    expect(owned.has("/_not-found")).toBe(false);
    expect(owned.has("/docs/_not-found")).toBe(false);
  });

  it("correctly handles a real route whose path itself starts with the basePath segment", () => {
    // Edge case: basePath is "/docs" AND the app has a page at app/docs/faq.
    // Verified against a real `next build`: outputs.*.pathname carry basePath as
    // a prefix, so a NORMAL /faq page is reported as "/docs/faq", while the
    // app/docs/faq page is reported as "/docs/docs/faq". Stripping exactly one
    // basePath segment yields the correct basePath-relative URL for each, so
    // public/faq (served at /docs/faq) and public/docs/faq (served at
    // /docs/docs/faq) are each shadowed by the right route and neither is
    // mangled.
    const owned = computeRouteOwnedUrlPaths(
      {
        pages: [],
        appPages: [
          { pathname: "/docs/faq" } as any, // normal /faq page
          { pathname: "/docs/docs/faq" } as any, // app/docs/faq page
        ],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
      },
      distDir,
      "/docs",
    );

    expect(owned.has("/faq")).toBe(true); // shadows public/faq
    expect(owned.has("/docs/faq")).toBe(true); // shadows public/docs/faq
    // The double segment is NOT collapsed away or left un-stripped.
    expect(owned.has("/docs/docs/faq")).toBe(false);
    expect(owned.size).toBe(2);
  });

  it("maps the basePath root to '/'", () => {
    const owned = computeRouteOwnedUrlPaths(
      {
        pages: [],
        appPages: [{ pathname: "/docs" } as any],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
      },
      distDir,
      "/docs",
    );

    expect(owned.has("/")).toBe(true);
  });

  it("excludes prerenders that are not fully static (ISR)", () => {
    const owned = computeRouteOwnedUrlPaths(
      {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [
          {
            type: "PRERENDER",
            id: "isr",
            pathname: "/isr",
            parentOutputId: "x",
            groupId: 1,
            config: { renderingMode: "STATIC" },
            fallback: {
              filePath: "/tmp/isr.html",
              initialRevalidate: 60,
              postponedState: undefined,
            },
          } as any,
        ],
        staticFiles: [],
      },
      distDir,
    );

    // We only claim FULLY static prerenders here, mirroring the manifest's
    // step-5 filter. Not claiming an ISR-only prerender URL is the conservative
    // direction: at worst a same-URL public file is copied as a few dead bytes
    // (an ISR page normally also appears in appPages and would be claimed
    // there). Under-claiming never drops a reachable asset, so it is the safe
    // failure mode; pin it.
    expect(owned.has("/isr")).toBe(false);
  });
});

describe("usesBuiltInImageLoader", () => {
  it("accepts the default loader and an unset loader", () => {
    expect(usesBuiltInImageLoader({})).toBe(true);
    expect(usesBuiltInImageLoader({ loader: "default" })).toBe(true);
  });

  it.each(["imgix", "cloudinary", "akamai", "custom"])(
    "rejects the %s loader",
    (loader) => {
      expect(usesBuiltInImageLoader({ loader })).toBe(false);
    },
  );

  it("rejects any loaderFile regardless of loader value", () => {
    // Next rejects loaderFile paired with a non-custom loader outright.
    expect(
      usesBuiltInImageLoader({ loader: "default", loaderFile: "/app/l.js" }),
    ).toBe(false);
  });
});

describe("generateHostingManifest — public/ filesystem routing", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    while (createdDirs.length > 0) {
      fs.rmSync(createdDirs.pop()!, { recursive: true, force: true });
    }
  });

  function projectWithPublicFiles(files: string[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-public-"));
    createdDirs.push(dir);
    for (const file of files) {
      const abs = path.join(dir, "public", ...file.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, "x");
    }
    return dir;
  }

  const indexOfSource = (
    manifest: { routes: { source: string }[] },
    needle: string,
  ) => manifest.routes.findIndex((r) => r.source.includes(needle));

  it("serves a public/ file ahead of a matching dynamic route", () => {
    const ctx = createMinimalBuildContext({
      projectDir: projectWithPublicFiles(["blog/press-kit.pdf"]),
      routing: {
        ...createMinimalBuildContext().routing,
        dynamicRoutes: [{ sourceRegex: "^/blog/([^/]+?)$" }] as any,
      },
    });

    const manifest = generateHostingManifest(ctx);
    const publicIdx = indexOfSource(manifest, "press-kit");
    const dynamicIdx = indexOfSource(manifest, "blog/([^/]");

    expect(publicIdx).toBeGreaterThanOrEqual(0);
    expect(dynamicIdx).toBeGreaterThanOrEqual(0);
    expect(publicIdx).toBeLessThan(dynamicIdx);

    const publicRoute = manifest.routes[publicIdx];
    expect(publicRoute.source).toBe("^/blog/press-kit\\.pdf$");
    expect(publicRoute.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
    expect(publicRoute.methods).toEqual(["GET", "HEAD"]);
  });

  it("serves public/ files with a browser-revalidating, shared-cacheable Cache-Control", () => {
    const ctx = createMinimalBuildContext({
      projectDir: projectWithPublicFiles(["logo.svg"]),
    });

    const manifest = generateHostingManifest(ctx);
    const logo = manifest.routes.find((r) => r.source === "^/logo\\.svg$");
    expect(logo?.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
  });

  it("regex-escapes every regex metacharacter in a public/ file name", () => {
    // Every character escapeRegExp handles: . * + ? ^ $ { } ( ) | [ ] \
    const fileName = "m.a*b+c?d^e$f{g}h(i)j|k[l]n\\o.png";
    const url = "/" + fileName;
    const ctx = createMinimalBuildContext({
      projectDir: projectWithPublicFiles([fileName]),
    });

    const manifest = generateHostingManifest(ctx);
    // The only non-catch-all route that matches this URL is the public/ route.
    // new RegExp() here also throws if an unescaped ( [ { slipped through.
    const route = manifest.routes.find(
      (r) => r.source !== "^/.*$" && new RegExp(r.source).test(url),
    );
    expect(route).toBeDefined();
    expect(route!.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
    // A near-miss at the first metachar position must not match, proving the
    // "." was escaped to a literal rather than matching any character.
    expect(new RegExp(route!.source).test(url.replace("m.a", "mXa"))).toBe(
      false,
    );
  });

  it("routes files reachable through a sibling directory symlink", () => {
    // public/b is a symlink to public/a; copyPublicTree copies files under both
    // names, so both must get routes (the walk must not dedup sibling aliases).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-symlink-"));
    createdDirs.push(dir);
    const pub = path.join(dir, "public");
    fs.mkdirSync(path.join(pub, "a"), { recursive: true });
    fs.writeFileSync(path.join(pub, "a", "x.png"), "x");
    fs.symlinkSync("a", path.join(pub, "b"));

    const manifest = generateHostingManifest(
      createMinimalBuildContext({ projectDir: dir }),
    );
    const sources = manifest.routes.map((r) => r.source);
    expect(sources).toContain("^/a/x\\.png$");
    expect(sources).toContain("^/b/x\\.png$");
  });

  it("serves a public/ file ahead of a fallback rewrite", () => {
    const ctx = createMinimalBuildContext({
      projectDir: projectWithPublicFiles(["logo.svg"]),
      routing: {
        ...createMinimalBuildContext().routing,
        fallback: [{ sourceRegex: "^/.*$" }] as any,
      },
    });

    const manifest = generateHostingManifest(ctx);
    const logoIdx = indexOfSource(manifest, "logo\\.svg");
    const fallbackIdx = manifest.routes.findIndex(
      (r) => r.source === "^/.*$" && r.target?.kind === "compute",
    );

    expect(logoIdx).toBeGreaterThanOrEqual(0);
    expect(fallbackIdx).toBeGreaterThanOrEqual(0);
    expect(logoIdx).toBeLessThan(fallbackIdx);
  });

  it("does not emit a public route a generated page already owns", () => {
    const ctx = createMinimalBuildContext({
      projectDir: projectWithPublicFiles(["about"]),
      outputs: {
        ...createMinimalBuildContext().outputs,
        pages: [{ pathname: "/about" } as any],
      },
    });

    const manifest = generateHostingManifest(ctx);
    const publicStaticAbout = manifest.routes.filter(
      (r) => r.source === "^/about$" && r.target?.kind === "static",
    );
    expect(publicStaticAbout).toHaveLength(0);
  });

  it("prepends basePath to the public route source", () => {
    const ctx = createMinimalBuildContext({
      projectDir: projectWithPublicFiles(["logo.svg"]),
      config: { basePath: "/docs" },
    });

    const manifest = generateHostingManifest(ctx);
    const logo = manifest.routes.find((r) => r.source.includes("logo\\.svg"));
    expect(logo?.source).toBe("^/docs/logo\\.svg$");
  });

  it("emits no public routes when public/ is absent", () => {
    const ctx = createMinimalBuildContext({ projectDir: "/does-not-exist" });
    const manifest = generateHostingManifest(ctx);
    const staticGetHead = manifest.routes.filter(
      (r) =>
        r.target?.kind === "static" &&
        r.methods?.length === 2 &&
        r.methods.includes("GET") &&
        r.methods.includes("HEAD"),
    );
    expect(staticGetHead).toHaveLength(0);
  });

  it("serves a symlinked public/ file, dereferencing it like the copy side", () => {
    const projectDir = projectWithPublicFiles(["real-logo.svg"]);
    const publicDir = path.join(projectDir, "public");
    fs.symlinkSync(
      path.join(publicDir, "real-logo.svg"),
      path.join(publicDir, "logo.svg"),
    );

    const manifest = generateHostingManifest(
      createMinimalBuildContext({ projectDir }),
    );
    const symlinked = manifest.routes.find((r) => r.source === "^/logo\\.svg$");
    expect(symlinked?.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
  });

  it("skips a public/ symlink that fails to stat instead of crashing", () => {
    const projectDir = projectWithPublicFiles(["logo.svg"]);
    const cyclic = path.join(projectDir, "public", "cyclic.svg");
    fs.symlinkSync(cyclic, cyclic);

    const manifest = generateHostingManifest(
      createMinimalBuildContext({ projectDir }),
    );
    expect(
      manifest.routes.find((r) => r.source === "^/logo\\.svg$"),
    ).toBeDefined();
    expect(
      manifest.routes.find((r) => r.source === "^/cyclic\\.svg$"),
    ).toBeUndefined();
  });

  it("does not recurse into a directory symlink that points at an ancestor", () => {
    const projectDir = projectWithPublicFiles(["logo.svg"]);
    const publicDir = path.join(projectDir, "public");
    fs.mkdirSync(path.join(publicDir, "sub"));
    fs.symlinkSync(publicDir, path.join(publicDir, "sub", "loop"));

    const manifest = generateHostingManifest(
      createMinimalBuildContext({ projectDir }),
    );
    expect(
      manifest.routes.find((r) => r.source === "^/logo\\.svg$"),
    ).toBeDefined();
    expect(manifest.routes.some((r) => r.source.includes("loop"))).toBe(false);
  });

  it("routes files under a followed directory symlink, agreeing with the copy side", () => {
    const projectDir = projectWithPublicFiles(["placeholder.txt"]);
    const external = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-ext-"));
    createdDirs.push(external);
    fs.writeFileSync(path.join(external, "brochure.pdf"), "x");
    fs.symlinkSync(external, path.join(projectDir, "public", "docs"));

    const manifest = generateHostingManifest(
      createMinimalBuildContext({ projectDir }),
    );
    expect(
      manifest.routes.find((r) => r.source === "^/docs/brochure\\.pdf$"),
    ).toBeDefined();
  });

  it("serves a public/ file ahead of an afterFiles rewrite", () => {
    const ctx = createMinimalBuildContext({
      projectDir: projectWithPublicFiles(["logo.svg"]),
      routing: {
        ...createMinimalBuildContext().routing,
        afterFiles: [{ sourceRegex: "^/.*$" }] as any,
      },
    });

    const manifest = generateHostingManifest(ctx);
    const logoIdx = indexOfSource(manifest, "logo\\.svg");
    const afterFilesIdx = manifest.routes.findIndex(
      (r) => r.source === "^/.*$" && r.target?.kind === "compute",
    );

    expect(logoIdx).toBeGreaterThanOrEqual(0);
    expect(afterFilesIdx).toBeGreaterThanOrEqual(0);
    expect(logoIdx).toBeLessThan(afterFilesIdx);
  });

  it("keeps public/ routes behind redirects and beforeFiles rewrites", () => {
    const ctx = createMinimalBuildContext({
      projectDir: projectWithPublicFiles(["logo.svg"]),
      routing: {
        ...createMinimalBuildContext().routing,
        beforeMiddleware: [
          { sourceRegex: "^/old$", destination: "/new", status: 308 },
        ] as any,
        beforeFiles: [{ sourceRegex: "^/bf-rewrite$" }] as any,
      },
    });

    const manifest = generateHostingManifest(ctx);
    const publicIdx = indexOfSource(manifest, "logo\\.svg");
    const redirectIdx = manifest.routes.findIndex(
      (r) => r.source === "^/old$" && r.target?.kind === "redirect",
    );
    const beforeFilesIdx = manifest.routes.findIndex(
      (r) => r.source === "^/bf-rewrite$" && r.target?.kind === "compute",
    );

    expect(publicIdx).toBeGreaterThanOrEqual(0);
    expect(redirectIdx).toBeGreaterThanOrEqual(0);
    expect(beforeFilesIdx).toBeGreaterThanOrEqual(0);
    expect(redirectIdx).toBeLessThan(publicIdx);
    expect(beforeFilesIdx).toBeLessThan(publicIdx);
  });
});

describe("prerenderDestFilename", () => {
  it("names pages .html and keeps an existing matching extension", () => {
    expect(prerenderDestFilename("/", undefined)).toBe("index.html");
    expect(prerenderDestFilename("/index", undefined)).toBe("index/index.html");
    expect(prerenderDestFilename("/about", "text/html; charset=utf-8")).toBe(
      "about.html",
    );
    expect(prerenderDestFilename("/sitemap.xml", "application/xml")).toBe(
      "sitemap.xml",
    );
    expect(prerenderDestFilename("/robots.txt", "text/plain")).toBe(
      "robots.txt",
    );
  });

  it("keeps a route's own extension when it is one the type allows", () => {
    expect(prerenderDestFilename("/photo.jpeg", "image/jpeg")).toBe(
      "photo.jpeg",
    );
    expect(prerenderDestFilename("/photo", "image/jpeg")).toBe("photo.jpg");
  });

  it("names a prerendered image route by its content type", () => {
    // The static origin derives Content-Type from the extension, so an
    // opengraph-image route saved as .html was served as text/html.
    expect(prerenderDestFilename("/lab/opengraph-image", "image/png")).toBe(
      "lab/opengraph-image.png",
    );
  });

  it("keeps RSC payloads at <route>.rsc.html", () => {
    expect(prerenderDestFilename("/about.rsc", "text/x-component")).toBe(
      "about.rsc.html",
    );
  });

  it("returns null for a content type the static origin cannot label", () => {
    // Saved as .html it would be served as text/html; the compute serves it.
    expect(prerenderDestFilename("/brochure", "application/pdf")).toBeNull();
  });
});

describe("prerendered route handlers", () => {
  function prerender(pathname: string, contentType: string) {
    return {
      type: "PRERENDER",
      id: pathname,
      pathname,
      parentOutputId: pathname,
      groupId: 1,
      config: {},
      fallback: {
        filePath: `/tmp${pathname}.body`,
        initialRevalidate: false,
        initialHeaders: { "content-type": contentType },
      },
    } as any;
  }

  it("rewrites known types by extension and leaves unknown types on the compute", () => {
    const ctx = createMinimalBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [
          { type: "APP_ROUTE", id: "/brochure", pathname: "/brochure" } as any,
        ],
        prerenders: [
          prerender("/lab/opengraph-image", "image/png"),
          prerender("/feed", "application/rss+xml"),
          prerender("/brochure", "application/pdf"),
        ],
        staticFiles: [],
      },
    });
    const manifest = generateHostingManifest(ctx);
    const target = (source: string) =>
      (
        manifest.routes.find(
          (r) => r.target.kind === "rewrite" && r.source.includes(source),
        )?.target as any
      )?.targetUri;
    expect(target("opengraph")).toBe("/lab/opengraph-image.png");
    expect(target("feed")).toBe("/feed.xml");
    expect(target("brochure")).toBeUndefined();
    expect(
      manifest.routes.some(
        (r) => r.source.includes("brochure") && r.target.kind === "compute",
      ),
    ).toBe(true);
  });
});

describe("draft mode", () => {
  let distDir: string;
  afterEach(() => {
    if (distDir)
      fs.rmSync(path.dirname(distDir), { recursive: true, force: true });
  });

  it("routes requests carrying the bypass cookie to the compute before the cache", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "draft-mode-"));
    distDir = path.join(root, ".next");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(
      path.join(distDir, "prerender-manifest.json"),
      JSON.stringify({
        version: 4,
        routes: {},
        dynamicRoutes: {},
        preview: { previewModeId: "abc123" },
      }),
    );
    const manifest = generateHostingManifest(
      createMinimalBuildContext({ distDir }),
    );
    const draft = manifest.routes.find((r) => r.lifecycle === "preCache");
    expect(draft).toBeDefined();
    expect(draft!.target).toEqual({ kind: "compute", computeName: "default" });
    expect(draft!.condition).toEqual({
      operationType: "Header",
      key: "cookie",
      value: "__prerender_bypass=abc123",
      operation: "Contains",
    });
    // A request without the cookie skips the route; it serves only its
    // compute target.
    expect(draft!.fallback).toBeUndefined();
    // After the hashed asset route, before anything a page could resolve to.
    expect(manifest.routes.indexOf(draft!)).toBe(1);
    const re = new RegExp(draft!.source);
    expect(re.test("/lab/draft")).toBe(true);
    expect(re.test("/")).toBe(true);
    expect(re.test("/_next/static/chunks/a.js")).toBe(false);
    expect(re.test("/_next/image")).toBe(false);
    expect(re.test("/_next/data/x.json")).toBe(true);
    expect(() => validateHostingManifest(manifest)).not.toThrow();
  });

  it("emits no draft route without a prerender manifest", () => {
    const manifest = generateHostingManifest(createMinimalBuildContext());
    expect(manifest.routes.some((r) => r.lifecycle === "preCache")).toBe(false);
  });
});

describe("generateHostingManifest — redirect has/missing condition mapping", () => {
  it.each([
    {
      name: "has header w/ value",
      has: [{ type: "header", key: "x-f", value: "beta" }],
      expected: {
        operationType: "Header",
        key: "x-f",
        value: "beta",
        operation: "Eq",
      },
    },
    {
      name: "has header no value",
      has: [{ type: "header", key: "x-f" }],
      expected: {
        operationType: "Header",
        key: "x-f",
        value: "",
        operation: "Contains",
      },
    },
    {
      name: "missing header w/ value",
      missing: [{ type: "header", key: "x-f", value: "beta" }],
      expected: {
        operationType: "Header",
        key: "x-f",
        value: "beta",
        operation: "NotEq",
      },
    },
    {
      name: "missing header no value",
      missing: [{ type: "header", key: "x-f" }],
      expected: {
        operationType: "Header",
        key: "x-f",
        value: "",
        operation: "Missing",
      },
    },
    {
      name: "has query w/ value",
      has: [{ type: "query", key: "utm", value: "google" }],
      expected: {
        operationType: "Query",
        key: "utm",
        value: "google",
        operation: "Eq",
      },
    },
    {
      name: "has query no value",
      has: [{ type: "query", key: "debug" }],
      expected: {
        operationType: "Query",
        key: "debug",
        value: "",
        operation: "Contains",
      },
    },
    {
      name: "missing query w/ value",
      missing: [{ type: "query", key: "utm", value: "google" }],
      expected: {
        operationType: "Query",
        key: "utm",
        value: "google",
        operation: "NotEq",
      },
    },
    {
      name: "missing query no value",
      missing: [{ type: "query", key: "debug" }],
      expected: {
        operationType: "Query",
        key: "debug",
        value: "",
        operation: "Missing",
      },
    },
    {
      name: "has host w/ value",
      has: [{ type: "host", key: "", value: "example.com" }],
      expected: {
        operationType: "Header",
        key: "host",
        value: "example.com",
        operation: "Eq",
      },
    },
    {
      name: "has host no value",
      has: [{ type: "host", key: "" }],
      expected: {
        operationType: "Header",
        key: "host",
        value: "",
        operation: "Contains",
      },
    },
    {
      name: "missing host w/ value",
      missing: [{ type: "host", key: "", value: "example.com" }],
      expected: {
        operationType: "Header",
        key: "host",
        value: "example.com",
        operation: "NotEq",
      },
    },
    {
      name: "missing host no value",
      missing: [{ type: "host", key: "" }],
      expected: {
        operationType: "Header",
        key: "host",
        value: "",
        operation: "Missing",
      },
    },
    {
      name: "has cookie w/ value",
      has: [{ type: "cookie", key: "session", value: "abc" }],
      expected: {
        operationType: "Header",
        key: "cookie",
        value: "session=abc",
        operation: "Contains",
      },
    },
    {
      name: "has cookie no value",
      has: [{ type: "cookie", key: "session" }],
      expected: {
        operationType: "Header",
        key: "cookie",
        value: "session",
        operation: "Contains",
      },
    },
    {
      name: "missing cookie",
      missing: [{ type: "cookie", key: "session", value: "abc" }],
      expected: {
        operationType: "Header",
        key: "cookie",
        value: "session",
        operation: "Missing",
      },
    },
  ] as {
    name: string;
    has?: RouteHas[];
    missing?: RouteHas[];
    expected: unknown;
  }[])("$name", ({ has, missing, expected }) => {
    const ctx = createMinimalBuildContext({
      routing: {
        ...createMinimalBuildContext().routing,
        beforeMiddleware: [
          {
            sourceRegex: "^/old$",
            destination: "/new",
            status: 307,
            ...(has !== undefined ? { has } : {}),
            ...(missing !== undefined ? { missing } : {}),
          },
        ] as any,
      },
    });

    const manifest = generateHostingManifest(ctx);
    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source === "^/old$",
    );

    expect(redirect!.condition).toEqual(expected);
  });
});

describe("generateHostingManifest — headers() rules", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (createdDirs.length > 0) {
      fs.rmSync(createdDirs.pop()!, { recursive: true, force: true });
    }
  });

  function distDirWithHeaders(headers: unknown[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-headers-"));
    createdDirs.push(dir);
    const distDir = path.join(dir, ".next");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(
      path.join(distDir, "routes-manifest.json"),
      JSON.stringify({ headers }),
    );
    return distDir;
  }

  it("emits a headers-kind route with the flattened headers map", () => {
    const ctx = createMinimalBuildContext({
      distDir: distDirWithHeaders([
        {
          source: "/(.*)",
          regex: "^/(?:(.*))$",
          headers: [
            { key: "x-frame-options", value: "DENY" },
            { key: "content-security-policy", value: "default-src 'self'" },
          ],
        },
      ]),
    });

    const manifest = generateHostingManifest(ctx);
    const headerRoute = manifest.routes.find(
      (r) => r.target.kind === "headers",
    );

    expect(headerRoute).toBeDefined();
    expect(headerRoute!.source).toBe("^/(?:(.*))$");
    expect(headerRoute!.target).toEqual({ kind: "headers" });
    expect(headerRoute!.headers).toEqual({
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'",
    });
    expect(headerRoute!.fallback).toBeUndefined();
    expect(() => validateHostingManifest(manifest)).not.toThrow();
  });

  it("positions header routes after redirects and before content routes", () => {
    const ctx = createMinimalBuildContext({
      distDir: distDirWithHeaders([
        {
          source: "/(.*)",
          regex: "^/header-rule$",
          headers: [{ key: "x-site", value: "on" }],
        },
      ]),
      routing: {
        ...createMinimalBuildContext().routing,
        beforeMiddleware: [
          { sourceRegex: "^/old$", destination: "/new", status: 308 },
        ] as any,
      },
      outputs: {
        ...createMinimalBuildContext().outputs,
        appPages: [{ pathname: "/about" } as any],
      },
    });

    const manifest = generateHostingManifest(ctx);
    const redirectIdx = manifest.routes.findIndex(
      (r) => r.target.kind === "redirect" && r.source === "^/old$",
    );
    const headerIdx = manifest.routes.findIndex(
      (r) => r.target.kind === "headers",
    );
    const contentIdx = manifest.routes.findIndex(
      (r) => r.target.kind === "compute" && r.source.includes("about"),
    );

    expect(redirectIdx).toBeGreaterThanOrEqual(0);
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(contentIdx).toBeGreaterThanOrEqual(0);
    expect(redirectIdx).toBeLessThan(headerIdx);
    expect(headerIdx).toBeLessThan(contentIdx);
  });

  it("positions header routes after redirects and before the _next/static and _next/image routes", () => {
    const ctx = createMinimalBuildContext({
      distDir: distDirWithHeaders([
        {
          source: "/(.*)",
          regex: "^(?:/(.*))(?:/)?$",
          headers: [{ key: "x-frame-options", value: "DENY" }],
        },
      ]),
      config: {
        images: { deviceSizes: [640], formats: ["image/webp"] },
      },
      routing: {
        ...createMinimalBuildContext().routing,
        beforeMiddleware: [
          { sourceRegex: "^/old$", destination: "/new", status: 308 },
        ] as any,
      },
    });

    const manifest = generateHostingManifest(ctx);
    const redirectIdx = manifest.routes.findIndex(
      (r) => r.target.kind === "redirect" && r.source === "^/old$",
    );
    const headerIdx = manifest.routes.findIndex(
      (r) => r.target.kind === "headers",
    );
    const staticIdx = manifest.routes.findIndex(
      (r) => r.source === "^/_next/static/.*$",
    );
    const imageIdx = manifest.routes.findIndex(
      (r) => r.target.kind === "imageOptimization",
    );

    expect(redirectIdx).toBeGreaterThanOrEqual(0);
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(staticIdx).toBeGreaterThanOrEqual(0);
    expect(imageIdx).toBeGreaterThanOrEqual(0);
    expect(redirectIdx).toBeLessThan(headerIdx);
    expect(headerIdx).toBeLessThan(staticIdx);
    expect(headerIdx).toBeLessThan(imageIdx);
  });

  it.each([
    {
      name: "a header has",
      condition: { has: [{ type: "header", key: "x-enabled", value: "true" }] },
    },
    {
      name: "a cookie missing",
      condition: { missing: [{ type: "cookie", key: "session" }] },
    },
    {
      name: "a query has",
      condition: { has: [{ type: "query", key: "preview" }] },
    },
    {
      name: "a query missing",
      condition: { missing: [{ type: "query", key: "preview" }] },
    },
  ])("skips and warns on a rule with $name", ({ condition }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx = createMinimalBuildContext({
      distDir: distDirWithHeaders([
        {
          source: "/conditional",
          regex: "^/conditional$",
          headers: [{ key: "x-flag", value: "1" }],
          ...condition,
        },
      ]),
    });

    const manifest = generateHostingManifest(ctx);

    expect(manifest.routes.some((r) => r.target.kind === "headers")).toBe(
      false,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("[nextjs]");
    expect(warn.mock.calls[0][0]).toContain("(source: /conditional)");
    expect(warn.mock.calls[0][0]).toContain(
      "conditional headers() rules are not supported yet",
    );
  });

  it("emits an unconditional rule without warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx = createMinimalBuildContext({
      distDir: distDirWithHeaders([
        {
          source: "/plain",
          regex: "^/plain$",
          headers: [{ key: "x-flag", value: "1" }],
        },
      ]),
    });

    const manifest = generateHostingManifest(ctx);

    expect(
      manifest.routes.filter((r) => r.target.kind === "headers"),
    ).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("carries basePath baked into the compiled regex through to the source", () => {
    const ctx = createMinimalBuildContext({
      config: { basePath: "/docs" },
      distDir: distDirWithHeaders([
        {
          source: "/(.*)",
          regex: "^/docs(?:/(.*))?$",
          headers: [{ key: "x-flag", value: "1" }],
        },
      ]),
    });

    const manifest = generateHostingManifest(ctx);
    const headerRoute = manifest.routes.find(
      (r) => r.target.kind === "headers",
    );

    expect(headerRoute!.source).toBe("^/docs(?:/(.*))?$");
  });

  it("preserves source order across multiple header rules", () => {
    const ctx = createMinimalBuildContext({
      distDir: distDirWithHeaders([
        { source: "/a", regex: "^/a$", headers: [{ key: "x-a", value: "1" }] },
        { source: "/b", regex: "^/b$", headers: [{ key: "x-b", value: "2" }] },
        { source: "/c", regex: "^/c$", headers: [{ key: "x-c", value: "3" }] },
      ]),
    });

    const manifest = generateHostingManifest(ctx);
    const headerSources = manifest.routes
      .filter((r) => r.target.kind === "headers")
      .map((r) => r.source);

    expect(headerSources).toEqual(["^/a$", "^/b$", "^/c$"]);
  });

  it("emits no header routes when routes-manifest.json is absent", () => {
    const ctx = createMinimalBuildContext({ distDir: "/does-not-exist/.next" });
    const manifest = generateHostingManifest(ctx);
    expect(manifest.routes.some((r) => r.target.kind === "headers")).toBe(
      false,
    );
  });
});

describe("readRoutesManifestHeaders", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    while (createdDirs.length > 0) {
      fs.rmSync(createdDirs.pop()!, { recursive: true, force: true });
    }
  });

  function distDirWith(content: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-rm-"));
    createdDirs.push(dir);
    const distDir = path.join(dir, ".next");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "routes-manifest.json"), content);
    return distDir;
  }

  it("returns [] when the manifest is absent", () => {
    expect(readRoutesManifestHeaders("/nope/.next")).toEqual([]);
  });

  it("returns [] when the manifest has no headers lane", () => {
    expect(readRoutesManifestHeaders(distDirWith("{}"))).toEqual([]);
  });

  it("returns the headers array when present", () => {
    const distDir = distDirWith(
      JSON.stringify({
        headers: [{ source: "/a", regex: "^/a$", headers: [] }],
      }),
    );
    expect(readRoutesManifestHeaders(distDir)).toHaveLength(1);
  });

  it("throws with the file path on malformed JSON", () => {
    const distDir = distDirWith("{invalid");
    expect(() => readRoutesManifestHeaders(distDir)).toThrow(
      /Failed to read or parse routes-manifest\.json/,
    );
  });
});

describe("isConditionalHeaderRule", () => {
  const rule = (
    partial: Partial<RoutesManifestHeader>,
  ): RoutesManifestHeader => ({
    source: "/x",
    regex: "^/x$",
    headers: [{ key: "k", value: "v" }],
    ...partial,
  });

  it.each([
    { name: "a header has", partial: { has: [{ type: "header", key: "h" }] } },
    {
      name: "a host has",
      partial: { has: [{ type: "host", key: "", value: "a.com" }] },
    },
    { name: "a query has", partial: { has: [{ type: "query", key: "q" }] } },
    {
      name: "a cookie missing",
      partial: { missing: [{ type: "cookie", key: "c" }] },
    },
  ] as { name: string; partial: Partial<RoutesManifestHeader> }[])(
    "is true for $name",
    ({ partial }) => {
      expect(isConditionalHeaderRule(rule(partial))).toBe(true);
    },
  );

  it("is false when has and missing are absent or empty", () => {
    expect(isConditionalHeaderRule(rule({}))).toBe(false);
    expect(isConditionalHeaderRule(rule({ has: [], missing: [] }))).toBe(false);
  });
});

describe("flattenHeaders", () => {
  it("flattens key/value entries into a map", () => {
    expect(
      flattenHeaders(
        [
          { key: "a", value: "1" },
          { key: "b", value: "2" },
        ],
        "/x",
      ),
    ).toEqual({ a: "1", b: "2" });
  });

  it("keeps the last value when a key repeats", () => {
    expect(
      flattenHeaders(
        [
          { key: "a", value: "first" },
          { key: "a", value: "last" },
        ],
        "/x",
      ),
    ).toEqual({ a: "last" });
  });

  it("lowercases names so a repeated name in another case keeps the last value", () => {
    expect(
      flattenHeaders(
        [
          { key: "Cache-Control", value: "first" },
          { key: "cache-control", value: "last" },
        ],
        "/x",
      ),
    ).toEqual({ "cache-control": "last" });
  });

  it("returns an empty map for no entries", () => {
    expect(flattenHeaders([], "/x")).toEqual({});
  });
});

describe("flattenHeaders validation", () => {
  it("accepts every RFC 9110 token character in a name", () => {
    const name = "!#$%&'*+-.^_`|~09AZaz";
    expect(flattenHeaders([{ key: name, value: "v" }], "/x")).toEqual({
      [name.toLowerCase()]: "v",
    });
  });

  it.each([
    { name: "a space", key: "x bad" },
    { name: "a colon", key: "x:bad" },
    { name: "an empty name", key: "" },
  ])("rejects a name with $name, naming the header and source", ({ key }) => {
    expect(() => flattenHeaders([{ key, value: "v" }], "/secure")).toThrow(
      `Invalid header "${key}" in headers() rule (source: /secure): Header name must be a valid HTTP token`,
    );
  });

  it.each([
    { name: "CRLF", value: "a\r\nset-cookie: x=1" },
    { name: "LF", value: "a\nb" },
    { name: "NUL", value: "a\0b" },
  ])("rejects a value containing $name", ({ value }) => {
    expect(() => flattenHeaders([{ key: "x-a", value }], "/secure")).toThrow(
      'Invalid header "x-a" in headers() rule (source: /secure): Invalid character in header content',
    );
  });
});

describe("generateHostingManifest — headers() rule validation", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    while (createdDirs.length > 0) {
      fs.rmSync(createdDirs.pop()!, { recursive: true, force: true });
    }
  });

  function distDirWithHeaders(headers: unknown[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nextjs-headers-v-"));
    createdDirs.push(dir);
    const distDir = path.join(dir, ".next");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(
      path.join(distDir, "routes-manifest.json"),
      JSON.stringify({ headers }),
    );
    return distDir;
  }

  it("rejects a source regex the fancy-regex engine cannot compile", () => {
    const ctx = createMinimalBuildContext({
      distDir: distDirWithHeaders([
        {
          source: "/(?P<name>x)",
          regex: "^/(?P<name>x)$",
          headers: [{ key: "x-flag", value: "1" }],
        },
      ]),
    });

    expect(() => generateHostingManifest(ctx)).toThrow(
      /Regex pattern rejected by Amplify's fancy-regex engine/,
    );
  });

  it("rejects an invalid header name, naming the rule source", () => {
    const ctx = createMinimalBuildContext({
      distDir: distDirWithHeaders([
        {
          source: "/secure",
          regex: "^/secure$",
          headers: [{ key: "x bad", value: "1" }],
        },
      ]),
    });

    expect(() => generateHostingManifest(ctx)).toThrow(
      'Invalid header "x bad" in headers() rule (source: /secure): Header name must be a valid HTTP token',
    );
  });
});

describe("RSC requests to fully static App Router pages", () => {
  const RSC_HEADERS = {
    vary: "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
    "content-type": "text/x-component",
    "x-nextjs-stale-time": "300",
    "x-nextjs-prerender": "1",
    "x-next-cache-tags": "_N_T_/layout,_N_T_/about/page",
  };
  const NEXT16_RSC = {
    header: "rsc",
    varyHeader:
      "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
    contentTypeHeader: "text/x-component",
    prefetchHeader: "next-router-prefetch",
    didPostponeHeader: "x-nextjs-postponed",
    suffix: ".rsc",
    prefetchSegmentHeader: "next-router-segment-prefetch",
    prefetchSegmentSuffix: ".segment.rsc",
    prefetchSegmentDirSuffix: ".segments",
    clientParamParsing: false,
    dynamicRSCPrerender: false,
  };

  function prerender(
    pathname: string,
    contentType: string,
    extra: {
      headers?: Record<string, string>;
      initialRevalidate?: number | false;
      renderingMode?: "STATIC" | "PARTIALLY_STATIC";
    } = {},
  ) {
    return {
      type: "PRERENDER" as const,
      id: `prerender-${pathname}`,
      pathname,
      parentOutputId: "app-page",
      groupId: 1,
      config: { renderingMode: extra.renderingMode ?? ("STATIC" as const) },
      fallback: {
        filePath: `/project/.next/server/app${pathname}`,
        initialRevalidate: extra.initialRevalidate ?? (false as const),
        initialHeaders: { "content-type": contentType, ...extra.headers },
      },
    };
  }

  /** The HTML page, its `.rsc` payload and two segments, as Next 16 reports them. */
  function pageWithPayloads(page: string, file: string, segmentKeys: string[]) {
    return [
      prerender(page, "text/html; charset=utf-8"),
      prerender(`${file}.rsc`, "text/x-component", { headers: RSC_HEADERS }),
      ...segmentKeys.map((key) =>
        prerender(`${file}.segments${key}.segment.rsc`, "text/x-component", {
          headers: { ...RSC_HEADERS, "x-nextjs-postponed": "2" },
        }),
      ),
    ];
  }
  const aboutPage = () =>
    pageWithPayloads("/about", "/about", ["/_tree", "/about/__PAGE__"]);

  function manifestFor(
    prerenders: any[],
    config: Record<string, unknown> = {},
    rsc: any = NEXT16_RSC,
  ) {
    const base = createMinimalBuildContext();
    return generateHostingManifest(
      createMinimalBuildContext({
        config,
        routing: { ...base.routing, rsc },
        outputs: { ...base.outputs, prerenders },
      }),
    );
  }

  function summarize(route: any) {
    return {
      condition: route.condition,
      target:
        route.target.kind === "rewrite"
          ? `rewrite ${route.target.targetUri}`
          : route.target.kind,
      fallback: route.fallback?.kind,
    };
  }

  const isRsc = {
    operationType: "Header",
    key: "rsc",
    value: "1",
    operation: "Eq",
  };
  const isPrefetch = { ...isRsc, key: "next-router-prefetch" };
  const segment = (value: string, operation = "Eq") => ({
    operationType: "Header",
    key: "next-router-segment-prefetch",
    value,
    operation,
  });

  it("orders segment, unknown-segment and navigation rules ahead of the HTML rewrite", () => {
    const manifest = manifestFor(aboutPage());
    expect(() => validateHostingManifest(manifest)).not.toThrow();
    const source = manifest.routes.find(
      (r) =>
        r.target.kind === "rewrite" && r.target.targetUri === "/about.html",
    )!.source;
    const forPage = manifest.routes.filter(
      (r) => r.source === source && r.methods?.includes("GET"),
    );
    expect(forPage.map(summarize)).toEqual([
      {
        condition: { and: [isRsc, isPrefetch, segment("/_tree")] },
        target: "rewrite /about.segments/_tree.segment.rsc.html",
        fallback: "compute",
      },
      {
        condition: { and: [isRsc, isPrefetch, segment("/about/__PAGE__")] },
        target: "rewrite /about.segments/about/__PAGE__.segment.rsc.html",
        fallback: "compute",
      },
      {
        condition: { and: [isRsc, isPrefetch, segment("/", "StartsWith")] },
        target: "compute",
        fallback: undefined,
      },
      {
        condition: isRsc,
        target: "rewrite /about.rsc.html",
        fallback: "compute",
      },
      {
        condition: undefined,
        target: "rewrite /about.html",
        fallback: "compute",
      },
    ]);
  });

  it("gives every conditioned rewrite a compute fallback", () => {
    const manifest = manifestFor([
      ...aboutPage(),
      ...pageWithPayloads("/", "/index", ["/_tree", "/__PAGE__"]),
    ]);
    const conditionedRewrites = manifest.routes.filter(
      (r) => r.condition && r.target.kind === "rewrite",
    );
    expect(conditionedRewrites.length).toBe(6);
    for (const route of conditionedRewrites) {
      expect(route.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });
    }
  });

  it("serves payloads with Next's headers and a viewer Cache-Control that is not stored", () => {
    const manifest = manifestFor(aboutPage());
    const byTarget = (uri: string) =>
      manifest.routes.find(
        (r) => r.target.kind === "rewrite" && r.target.targetUri === uri,
      )!;
    const navigation = byTarget("/about.rsc.html");
    expect(navigation.target).toMatchObject({
      cacheControl: "public, max-age=3600",
    });
    expect(navigation.headers).toEqual({
      "content-type": "text/x-component",
      vary: NEXT16_RSC.varyHeader,
      "x-nextjs-stale-time": "300",
      "x-nextjs-prerender": "1",
      "cache-control":
        "private, no-cache, no-store, max-age=0, must-revalidate",
    });
    // The client discards a segment response without x-nextjs-postponed: 2.
    expect(byTarget("/about.segments/_tree.segment.rsc.html").headers).toEqual({
      ...navigation.headers,
      "x-nextjs-postponed": "2",
    });
    expect(byTarget("/about.html").headers).toEqual({
      vary: NEXT16_RSC.varyHeader,
    });
  });

  it("names the root page's payloads index.rsc under basePath", () => {
    const manifest = manifestFor(
      pageWithPayloads("/docs", "/docs/index", ["/_tree", "/__PAGE__"]),
      {
        basePath: "/docs",
      },
    );
    const navigation = manifest.routes.find(
      (r) => r.condition && "key" in r.condition && r.target.kind === "rewrite",
    )!;
    expect(navigation.target).toMatchObject({
      targetUri: "/docs/index.rsc.html",
    });
    // Same source as the page's HTML rewrite, so the two always agree on
    // which URLs are the root page.
    const html = manifest.routes.find(
      (r) =>
        r.target.kind === "rewrite" &&
        r.target.targetUri === "/docs/index.html",
    )!;
    expect(navigation.source).toBe(html.source);
    expect(new RegExp(navigation.source).test("/docs")).toBe(true);
    expect(new RegExp(navigation.source).test("/docs/about")).toBe(false);
    expect(
      manifest.routes.some(
        (r) =>
          r.target.kind === "rewrite" &&
          r.target.targetUri === "/docs/index.segments/_tree.segment.rsc.html",
      ),
    ).toBe(true);
  });

  it.each([
    { config: {}, url: "/", file: "/index.rsc.html", not: ["//"] },
    {
      config: { trailingSlash: true },
      url: "/",
      file: "/index.rsc.html",
      not: ["//"],
    },
    {
      config: { basePath: "/docs" },
      url: "/docs",
      file: "/docs/index.rsc.html",
      not: ["/docs//", "/docsx"],
    },
    {
      config: { basePath: "/docs", trailingSlash: true },
      url: "/docs/",
      file: "/docs/index.rsc.html",
      not: ["/docs//", "/docs"],
    },
  ])(
    "matches the root page's own URL $url with config $config",
    ({ config, url, file, not }) => {
      const base = (config as { basePath?: string }).basePath ?? "";
      const manifest = manifestFor(
        pageWithPayloads(base || "/", `${base}/index`, ["/_tree"]),
        config,
      );
      const navigation = manifest.routes.find(
        (r) => r.target.kind === "rewrite" && r.target.targetUri === file,
      )!;
      const html = manifest.routes.find(
        (r) =>
          r.target.kind === "rewrite" &&
          r.target.targetUri === file.replace(".rsc.html", ".html"),
      )!;
      for (const route of [navigation, html]) {
        expect(new RegExp(route.source).test(url)).toBe(true);
        for (const other of not) {
          expect(new RegExp(route.source).test(other)).toBe(false);
        }
      }
    },
  );

  it("matches the trailing-slash URL when trailingSlash is set", () => {
    const manifest = manifestFor(aboutPage(), {
      trailingSlash: true,
    });
    const navigation = manifest.routes.find(
      (r) =>
        r.target.kind === "rewrite" && r.target.targetUri === "/about.rsc.html",
    )!;
    expect(new RegExp(navigation.source).test("/about/")).toBe(true);
  });

  it("falls back to Next's header names when routing.rsc omits them", () => {
    const manifest = manifestFor(
      aboutPage(),
      {},
      {
        header: "RSC",
        varyHeader: "RSC, Next-Router-State-Tree, Next-Router-Prefetch",
        contentTypeHeader: "text/x-component",
        prefetchHeader: "Next-Router-Prefetch",
      },
    );
    const conditions = manifest.routes
      .filter((r) => r.condition)
      .map((r) => JSON.stringify(r.condition));
    expect(conditions.join()).not.toMatch(/"key":"[^"]*[A-Z]/);
    expect(conditions.join()).toContain('"key":"next-router-segment-prefetch"');
  });

  it("adds no RSC rules for pages without a fully static .rsc payload", () => {
    const manifest = manifestFor([
      // Pages Router: HTML only.
      prerender("/legacy", "text/html; charset=utf-8"),
      // ISR: the page is not materialized at all.
      prerender("/isr", "text/html; charset=utf-8", { initialRevalidate: 60 }),
      prerender("/isr.rsc", "text/x-component", { initialRevalidate: 60 }),
      // PPR.
      prerender("/ppr", "text/html; charset=utf-8", {
        renderingMode: "PARTIALLY_STATIC",
      }),
      prerender("/ppr.rsc", "text/x-component", {
        renderingMode: "PARTIALLY_STATIC",
      }),
      // Static HTML whose flight payload revalidates.
      prerender("/mixed", "text/html; charset=utf-8"),
      prerender("/mixed.rsc", "text/x-component", { initialRevalidate: 60 }),
    ]);
    expect(manifest.routes.filter((r) => r.condition)).toEqual([]);
    const legacy = manifest.routes.find(
      (r) =>
        r.target.kind === "rewrite" && r.target.targetUri === "/legacy.html",
    )!;
    expect(legacy.headers).toBeUndefined();
  });

  describe("routes size budget", () => {
    const blogPages = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        pageWithPayloads(`/blog/post-${i}`, `/blog/post-${i}`, [
          "/_tree",
          `/blog/post-${i}/__PAGE__`,
        ]),
      ).flat();
    const routesBytes = (m: { routes: unknown[] }) =>
      Buffer.byteLength(JSON.stringify(m.routes));
    const segmentPrefetchAny = {
      and: [isRsc, isPrefetch, segment("/", "StartsWith")],
    };
    const rewritesTo = (m: { routes: any[] }, test: (uri: string) => boolean) =>
      m.routes.filter(
        (r) => r.target.kind === "rewrite" && test(r.target.targetUri),
      );
    const segmentRewrites = (m: { routes: any[] }) =>
      rewritesTo(m, (uri) => uri.includes(".segments/"));
    const navigationRewrites = (m: { routes: any[] }) =>
      rewritesTo(
        m,
        (uri) => uri.endsWith(".rsc.html") && !uri.includes(".segments/"),
      );
    const siteWideRules = (m: { routes: any[] }) =>
      m.routes.filter((r) => r.condition && r.source.includes("(?:/(?!_next/"));

    afterEach(() => vi.restoreAllMocks());

    it.each([
      { pages: 120, basePath: "", condition: () => segmentPrefetchAny },
      { pages: 120, basePath: "/docs", condition: () => segmentPrefetchAny },
      { pages: 400, basePath: "", condition: () => isRsc },
      { pages: 400, basePath: "/docs", condition: () => isRsc },
    ])(
      "places the site-wide rule after redirects and beforeFiles and ahead of every page ($pages pages, basePath '$basePath')",
      ({ pages, basePath, condition }) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const base = createMinimalBuildContext();
        const prefix = (p: string) => `${basePath}${p}`;
        const manifest = generateHostingManifest(
          createMinimalBuildContext({
            config: basePath ? { basePath } : {},
            routing: {
              ...base.routing,
              rsc: NEXT16_RSC,
              beforeMiddleware: [
                {
                  sourceRegex: `^${prefix("/legacy")}$`,
                  destination: prefix("/about"),
                  status: 308,
                },
              ],
              beforeFiles: [
                {
                  sourceRegex: `^${prefix("/old")}$`,
                  destination: prefix("/new"),
                },
              ],
            },
            outputs: {
              ...base.outputs,
              prerenders: blogPages(pages).map((p) => ({
                ...p,
                pathname: prefix(p.pathname),
              })),
            },
          }),
        );
        const [rule, ...others] = siteWideRules(manifest);
        expect(others).toEqual([]);
        expect(rule.condition).toEqual(condition());
        const at = manifest.routes.indexOf(rule);
        const redirect = manifest.routes.findIndex(
          (r) => r.target.kind === "redirect" && r.source.includes("legacy"),
        );
        const beforeFiles = manifest.routes.findIndex((r) =>
          r.source.includes("old"),
        );
        const firstHtml = manifest.routes.findIndex(
          (r) =>
            r.target.kind === "rewrite" &&
            r.target.targetUri.endsWith(".html") &&
            !r.target.targetUri.endsWith(".rsc.html"),
        );
        expect(redirect).toBeGreaterThanOrEqual(0);
        expect(beforeFiles).toBeGreaterThanOrEqual(0);
        expect(at).toBeGreaterThan(redirect);
        expect(at).toBeGreaterThan(beforeFiles);
        expect(at).toBeLessThan(firstHtml);
        expect(manifest.routes.at(-1)!.source).toBe("^/.*$");
        const source = new RegExp(rule.source);
        expect(source.test(prefix("/blog/post-7"))).toBe(true);
        expect(source.test(prefix("/_next/static/a.js"))).toBe(false);
        if (basePath) {
          expect(source.test(basePath)).toBe(true);
          expect(source.test("/blog/post-7")).toBe(false);
        }
      },
    );

    it("warns that the deployment may be rejected when even one rule leaves the routes over the budget", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      manifestFor(blogPages(700));
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("the deployment may be rejected"),
      );
    });

    it("keeps every per-page rule when the routes fit", () => {
      const manifest = manifestFor(blogPages(20));
      expect(segmentRewrites(manifest)).toHaveLength(40);
      expect(navigationRewrites(manifest)).toHaveLength(20);
      expect(siteWideRules(manifest)).toEqual([]);
    });

    it("sends segment prefetches to the compute with one rule when the per-page segment rules do not fit", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const manifest = manifestFor(blogPages(120));
      expect(() => validateHostingManifest(manifest)).not.toThrow();
      expect(routesBytes(manifest)).toBeLessThanOrEqual(
        RSC_ROUTES_BUDGET_BYTES,
      );
      expect(segmentRewrites(manifest)).toEqual([]);
      expect(navigationRewrites(manifest)).toHaveLength(120);
      const [rule, ...others] = siteWideRules(manifest);
      expect(others).toEqual([]);
      expect(rule).toMatchObject({
        condition: { and: [isRsc, isPrefetch, segment("/", "StartsWith")] },
        target: { kind: "compute", computeName: "default" },
      });
      // Ahead of every page's navigation rule, so it sees segment prefetches first.
      expect(manifest.routes.indexOf(rule)).toBeLessThan(
        manifest.routes.indexOf(navigationRewrites(manifest)[0]),
      );
      expect(new RegExp(rule.source).test("/blog/post-7")).toBe(true);
      expect(new RegExp(rule.source).test("/_next/static/a.js")).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("segment prefetches are served by the compute"),
      );
    });

    it("sends every RSC request to the compute with one rule when the navigation rules do not fit either", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const manifest = manifestFor(blogPages(400));
      expect(() => validateHostingManifest(manifest)).not.toThrow();
      expect(segmentRewrites(manifest)).toEqual([]);
      expect(navigationRewrites(manifest)).toEqual([]);
      const [rule, ...others] = siteWideRules(manifest);
      expect(others).toEqual([]);
      expect(rule).toMatchObject({
        condition: isRsc,
        target: { kind: "compute", computeName: "default" },
      });
      const html = rewritesTo(manifest, (uri) => uri.endsWith("0.html"));
      expect(html.length).toBeGreaterThan(0);
      for (const route of html) expect(route.headers).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("RSC requests are served by the compute"),
      );
      expect(routesBytes(manifest)).toBeLessThanOrEqual(
        RSC_ROUTES_BUDGET_BYTES,
      );
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining("may be rejected"),
      );

      // At most one rule more than the same site without flight payloads.
      const htmlOnly = manifestFor(
        blogPages(400).filter((p) => !p.pathname.includes(".")),
      );
      expect(routesBytes(manifest) - routesBytes(htmlOnly)).toBeLessThan(400);
    });
  });
});
