import { describe, it, expect, vi } from "vitest";
import { generateHostingManifest } from "../../src/manifest-generator.js";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import type { BuildContext } from "../../src/types.js";

vi.mock("@aws-amplifygen3/deployment-manifest/regex", () => ({
  assertValidRegex: (_pattern: string) => {},
}));

function createBuildContext(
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

function makePrerender(pathname: string) {
  return {
    type: "PRERENDER" as const,
    id: `prerender-${pathname.replace(/\//g, "-")}`,
    pathname,
    parentOutputId: "x",
    groupId: 1,
    config: { renderingMode: "STATIC" as const },
    fallback: {
      filePath: `/project/.next/server/app${pathname || "/index"}.html`,
      initialRevalidate: false as const,
      postponedState: undefined,
    },
  } as any;
}

describe("Prerendered pages emit GET/HEAD static + POST compute pair", () => {
  it("emits methods: [GET, HEAD] on the rewrite route and methods: [POST] on the companion compute route", () => {
    const ctx = createBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [makePrerender("/"), makePrerender("/about")],
        staticFiles: [],
      },
    });

    const manifest = generateHostingManifest(ctx);

    const aboutRewrite = manifest.routes.find(
      (r) =>
        r.target?.kind === "rewrite" &&
        (r.target as any).targetUri === "/about.html",
    );
    expect(aboutRewrite).toBeDefined();
    expect(aboutRewrite!.methods).toEqual(["GET", "HEAD"]);
    expect(aboutRewrite!.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });

    const rewriteIdx = manifest.routes.indexOf(aboutRewrite!);
    const postRoute = manifest.routes[rewriteIdx + 1];
    expect(postRoute).toBeDefined();
    expect(postRoute.source).toBe(aboutRewrite!.source);
    expect(postRoute.methods).toEqual(["POST"]);
    expect(postRoute.target).toEqual({
      kind: "compute",
      computeName: "default",
    });
    expect(postRoute.fallback).toBeUndefined();
  });

  it("emits the index route pair with GET/HEAD rewrite and POST compute", () => {
    const ctx = createBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [makePrerender("/")],
        staticFiles: [],
      },
    });

    const manifest = generateHostingManifest(ctx);

    const indexRewrite = manifest.routes.find(
      (r) =>
        r.target?.kind === "rewrite" &&
        (r.target as any).targetUri === "/index.html",
    );
    expect(indexRewrite).toBeDefined();
    expect(indexRewrite!.methods).toEqual(["GET", "HEAD"]);
    expect(indexRewrite!.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });

    const rewriteIdx = manifest.routes.indexOf(indexRewrite!);
    const postRoute = manifest.routes[rewriteIdx + 1];
    expect(postRoute.source).toBe(indexRewrite!.source);
    expect(postRoute.methods).toEqual(["POST"]);
    expect(postRoute.target).toEqual({
      kind: "compute",
      computeName: "default",
    });
    expect(postRoute.fallback).toBeUndefined();
  });

  it("produces a valid manifest with method-constrained routes", () => {
    const ctx = createBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [makePrerender("/"), makePrerender("/about")],
        staticFiles: [],
      },
    });

    const manifest = generateHostingManifest(ctx);
    expect(() => validateHostingManifest(manifest)).not.toThrow();
  });
});

describe("Static assets remain method-unconstrained", () => {
  it("does NOT add methods to the /_next/static/* route", () => {
    const ctx = createBuildContext();
    const manifest = generateHostingManifest(ctx);

    const staticRoute = manifest.routes.find((r) =>
      r.source.includes("_next/static"),
    );
    expect(staticRoute).toBeDefined();
    expect(staticRoute!.methods).toBeUndefined();
  });

  it("does NOT add methods to the catch-all fallback route", () => {
    const ctx = createBuildContext();
    const manifest = generateHostingManifest(ctx);

    const catchAll = manifest.routes[manifest.routes.length - 1];
    expect(catchAll.source).toBe("^/.*$");
    expect(catchAll.methods).toBeUndefined();
  });
});

describe("Dynamic/SSR pages remain unchanged", () => {
  it("does NOT add methods to dynamic compute routes", () => {
    const ctx = createBuildContext({
      routing: {
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [{ sourceRegex: "^/blog/([^/]+?)$" }] as any,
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
    const dynamicRoutes = manifest.routes.filter(
      (r) => r.target?.kind === "compute" && r.source.includes("blog"),
    );
    expect(dynamicRoutes.length).toBeGreaterThan(0);
    for (const route of dynamicRoutes) {
      expect(route.methods).toBeUndefined();
    }
  });

  it("does NOT add methods to non-prerendered app page compute routes", () => {
    const ctx = createBuildContext({
      outputs: {
        pages: [],
        appPages: [
          {
            type: "APP_PAGE",
            id: "contact",
            filePath: "/project/.next/server/app/contact.js",
            pathname: "/contact",
            sourcePage: "/contact/page",
            runtime: "nodejs",
            assets: {},
            config: {},
          } as any,
        ],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
      },
    });

    const manifest = generateHostingManifest(ctx);
    const contactRoute = manifest.routes.find(
      (r) => r.target?.kind === "compute" && r.source.includes("contact"),
    );
    expect(contactRoute).toBeDefined();
    expect(contactRoute!.methods).toBeUndefined();
  });
});

describe("POST companion route precedes catch-all", () => {
  it("places POST compute routes before the catch-all fallback", () => {
    const ctx = createBuildContext({
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [makePrerender("/"), makePrerender("/about")],
        staticFiles: [],
      },
    });

    const manifest = generateHostingManifest(ctx);
    const catchAllIdx = manifest.routes.findIndex((r) => r.source === "^/.*$");
    const postRoutes = manifest.routes.filter(
      (r) => r.methods?.includes("POST") && r.target?.kind === "compute",
    );

    expect(postRoutes.length).toBe(2);
    for (const route of postRoutes) {
      expect(manifest.routes.indexOf(route)).toBeLessThan(catchAllIdx);
    }
  });
});
