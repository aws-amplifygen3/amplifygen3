import { describe, it, expect } from "vitest";
import { generateManifest } from "../src/manifest-generator";

/**
 * Tests for manifest generation fixes:
 * 1. /_image endpoint not duplicated in SSR routes
 * 2. Error pages (/404, /500) excluded from trailing slash redirects
 * 3. SSR routes apply trailing slash mode
 * 4. astroPatternToRegex uses exact match (no optional trailing slash)
 */

function createBaseInput(overrides: Record<string, any> = {}) {
  return {
    routes: [],
    pages: [],
    computeName: "default",
    basePath: "",
    trailingSlash: "always",
    hasSSR: true,
    ...overrides,
  };
}

describe("manifest-generator fixes", () => {
  describe("/_image endpoint deduplication", () => {
    it("should not emit /_image as an SSR compute route when image optimization is configured", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/_image",
            patternRegex: /^\/_image$/,
            isPrerendered: false,
            type: "endpoint",
          },
          {
            pathname: "/dashboard",
            patternRegex: /^\/dashboard$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        imageSettings: {
          sizes: [640, 1080],
          domains: [],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      });

      const manifest = generateManifest(input);

      // Should have imageOptimization route
      const imageOptRoute = manifest.routes.find(
        (r) => r.target.kind === "imageOptimization",
      );
      expect(imageOptRoute).toBeDefined();

      // Should NOT have a compute route for /_image
      const imageComputeRoutes = manifest.routes.filter(
        (r) => r.target.kind === "compute" && r.source.includes("_image"),
      );
      expect(imageComputeRoutes).toHaveLength(0);

      // Should still have the dashboard compute route
      const dashboardRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("dashboard"),
      );
      expect(dashboardRoute).toBeDefined();
    });
  });

  describe("error pages excluded from trailing slash redirects", () => {
    it("should not generate a slash redirect for /404 with trailingSlash: always", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/404",
            patternRegex: /^\/404$/,
            isPrerendered: true,
            type: "page",
          },
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/404" }, { pathname: "/about" }],
        trailingSlash: "always",
      });

      const manifest = generateManifest(input);

      const redirects = manifest.routes.filter(
        (r) => r.target.kind === "redirect" && r.target.statusCode === 308,
      );

      // /about should have a redirect, /404 should NOT
      const aboutRedirect = redirects.find((r) => r.source.includes("about"));
      expect(aboutRedirect).toBeDefined();
      expect(aboutRedirect!.target.targetUri).toBe("/about/");

      const notFoundRedirect = redirects.find((r) => r.source.includes("404"));
      expect(notFoundRedirect).toBeUndefined();
    });

    it("should not generate a slash redirect for /500 with trailingSlash: always", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/500",
            patternRegex: /^\/500$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/500" }],
        trailingSlash: "always",
      });

      const manifest = generateManifest(input);

      const redirects = manifest.routes.filter(
        (r) => r.target.kind === "redirect" && r.target.statusCode === 308,
      );
      const serverErrorRedirect = redirects.find((r) =>
        r.source.includes("500"),
      );
      expect(serverErrorRedirect).toBeUndefined();
    });

    it("should not generate a slash redirect for /404 or /500 in SSR routes", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/404",
            patternRegex: /^\/404$/,
            isPrerendered: false,
            type: "page",
          },
          {
            pathname: "/500",
            patternRegex: /^\/500$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        pages: [{ pathname: "/404" }, { pathname: "/500" }],
        trailingSlash: "always",
      });

      const manifest = generateManifest(input);

      // Neither /404 nor /500 should appear as compute routes
      const computeRoutes = manifest.routes.filter(
        (r) => r.target.kind === "compute",
      );
      const errorCompute = computeRoutes.filter(
        (r) => r.source.includes("404") || r.source.includes("500"),
      );
      expect(errorCompute).toHaveLength(0);
    });
  });

  describe("SSR routes apply trailing slash mode", () => {
    it("with trailingSlash: always, SSR routes require trailing slash", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/dashboard",
            patternRegex: /^\/dashboard$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        trailingSlash: "always",
      });

      const manifest = generateManifest(input);

      const dashboardRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("dashboard"),
      );
      expect(dashboardRoute).toBeDefined();

      const re = new RegExp(dashboardRoute!.source);
      expect(re.test("/dashboard/")).toBe(true);
      expect(re.test("/dashboard")).toBe(false);
    });

    it("with trailingSlash: never, SSR routes do not require trailing slash", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/dashboard",
            patternRegex: /^\/dashboard$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        trailingSlash: "never",
      });

      const manifest = generateManifest(input);

      const dashboardRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("dashboard"),
      );
      expect(dashboardRoute).toBeDefined();

      const re = new RegExp(dashboardRoute!.source);
      expect(re.test("/dashboard")).toBe(true);
      expect(re.test("/dashboard/")).toBe(false);
    });

    it("with trailingSlash: ignore, SSR routes accept both forms", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/dashboard",
            patternRegex: /^\/dashboard$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        trailingSlash: "ignore",
      });

      const manifest = generateManifest(input);

      const dashboardRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("dashboard"),
      );
      expect(dashboardRoute).toBeDefined();

      const re = new RegExp(dashboardRoute!.source);
      expect(re.test("/dashboard")).toBe(true);
      expect(re.test("/dashboard/")).toBe(true);
    });
  });

  describe("astroPatternToRegex exact match", () => {
    it("prerendered routes with trailingSlash: always match only with slash", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/about" }],
        trailingSlash: "always",
      });

      const manifest = generateManifest(input);

      const staticRoute = manifest.routes.find(
        (r) => r.target.kind === "static" && r.source.includes("about"),
      );
      expect(staticRoute).toBeDefined();

      const re = new RegExp(staticRoute!.source);
      expect(re.test("/about/")).toBe(true);
      expect(re.test("/about")).toBe(false);
    });

    it("prerendered routes with trailingSlash: never match only without slash", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/about" }],
        trailingSlash: "never",
      });

      const manifest = generateManifest(input);

      const staticRoute = manifest.routes.find(
        (r) => r.target.kind === "static" && r.source.includes("about"),
      );
      expect(staticRoute).toBeDefined();

      const re = new RegExp(staticRoute!.source);
      expect(re.test("/about")).toBe(true);
      expect(re.test("/about/")).toBe(false);
    });

    it("fallback (no patternRegex) produces exact match without optional slash", () => {
      const input = createBaseInput({
        routes: [
          {
            pathname: "/about",
            // no patternRegex — exercises the fallback
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/about" }],
        trailingSlash: "never",
      });

      const manifest = generateManifest(input);
      const staticRoute = manifest.routes.find(
        (r) => r.target.kind === "static" && r.source.includes("about"),
      );
      expect(staticRoute).toBeDefined();

      const re = new RegExp(staticRoute!.source);
      expect(re.test("/about")).toBe(true);
      expect(re.test("/about/")).toBe(false);
    });
  });
});

describe("generateManifest — structure and ordering", () => {
  it("produces a valid manifest with version, routes, compute, and staticAssets", () => {
    const manifest = generateManifest(createBaseInput());

    expect(manifest.version).toBe(1);
    expect(manifest.routes).toBeInstanceOf(Array);
    expect(manifest.compute).toHaveProperty("default");
    expect(manifest.staticAssets).toBe("static");
  });

  it("first route is always immutable _astro/* static assets", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: true,
            type: "page",
          },
        ],
      }),
    );

    expect(manifest.routes[0].source).toBe("^/_astro/.*$");
    expect(manifest.routes[0].target.kind).toBe("static");
    expect(manifest.routes[0].target.cacheControl).toContain("immutable");
  });

  it("last route is always the catch-all fallback", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: false,
            type: "page",
          },
        ],
      }),
    );

    const lastRoute = manifest.routes[manifest.routes.length - 1];
    expect(lastRoute.source).toBe("^/.*$");
    expect(lastRoute.target.kind).toBe("static");
    expect(lastRoute.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("uses custom computeName throughout", () => {
    const manifest = generateManifest(
      createBaseInput({
        computeName: "my-server",
        routes: [
          {
            pathname: "/page",
            patternRegex: /^\/page$/,
            isPrerendered: false,
            type: "page",
          },
        ],
      }),
    );

    expect(manifest.compute).toHaveProperty("my-server");
    expect(manifest.compute["my-server"].directory).toBe("compute/my-server");

    const computeRoute = manifest.routes.find(
      (r) => r.target.kind === "compute",
    );
    expect(computeRoute!.target.computeName).toBe("my-server");
  });

  it("compute entry has NodeJs-24.x runtime and index.js entrypoint", () => {
    const manifest = generateManifest(createBaseInput());

    expect(manifest.compute["default"]).toEqual({
      runtime: "NodeJs-24.x",
      directory: "compute/default",
      entrypoint: "index.js",
    });
  });
});

describe("generateManifest — image optimization", () => {
  it("includes imageOptimization route when imageSettings provided and hasSSR", () => {
    const manifest = generateManifest(
      createBaseInput({
        imageSettings: {
          sizes: [640, 1080],
          domains: ["example.com"],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      }),
    );

    const imageRoute = manifest.routes.find(
      (r) => r.target.kind === "imageOptimization",
    );
    expect(imageRoute).toBeDefined();
    expect(imageRoute!.source).toBe("^/_image(?:\\/)?$");
    expect(manifest.imageSettings).toBeDefined();
    expect(manifest.imageSettings!.domains).toContain("example.com");
  });

  it("does not include imageOptimization route when hasSSR is false", () => {
    const manifest = generateManifest(
      createBaseInput({
        hasSSR: false,
        imageSettings: {
          sizes: [640],
          domains: [],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      }),
    );

    const imageRoute = manifest.routes.find(
      (r) => r.target.kind === "imageOptimization",
    );
    expect(imageRoute).toBeUndefined();
  });

  it("does not include imageSettings in manifest when not provided", () => {
    const manifest = generateManifest(createBaseInput());
    expect(manifest.imageSettings).toBeUndefined();
  });
});

describe("generateManifest — redirect routes", () => {
  it("generates redirect routes from routes with type redirect and string redirect", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/old-page",
            patternRegex: /^\/old-page$/,
            isPrerendered: false,
            type: "redirect",
            redirect: "/new-page",
          },
        ],
      }),
    );

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("old-page"),
    );
    expect(redirect).toBeDefined();
    expect(redirect!.target.statusCode).toBe(301);
    expect(redirect!.target.targetUri).toBe("/new-page");
  });

  it("generates redirect routes from object-form redirect with custom status", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/moved",
            patternRegex: /^\/moved$/,
            isPrerendered: false,
            type: "redirect",
            redirect: { destination: "/new-location", status: 302 },
          },
        ],
      }),
    );

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("moved"),
    );
    expect(redirect).toBeDefined();
    expect(redirect!.target.statusCode).toBe(302);
    expect(redirect!.target.targetUri).toBe("/new-location");
  });

  it("skips redirect routes without a redirect property", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/broken",
            patternRegex: /^\/broken$/,
            isPrerendered: false,
            type: "redirect",
            // no redirect property
          },
        ],
      }),
    );

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("broken"),
    );
    expect(redirect).toBeUndefined();
  });
});

describe("generateManifest — prerendered (static) routes", () => {
  it("generates static routes for prerendered pages", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/blog",
            patternRegex: /^\/blog$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/blog" }],
        trailingSlash: "ignore",
      }),
    );

    const blogRoute = manifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("blog"),
    );
    expect(blogRoute).toBeDefined();
    expect(blogRoute!.target.cacheControl).toBe("public, max-age=3600");
    expect(blogRoute!.fallback).toEqual({ kind: "static" });
  });

  it("does not generate routes for prerendered redirect-type routes", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/old",
            patternRegex: /^\/old$/,
            isPrerendered: true,
            type: "redirect",
            redirect: "/new",
          },
        ],
      }),
    );

    // Should appear as a redirect (step 3), not a static route (step 4)
    const staticOld = manifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("old"),
    );
    expect(staticOld).toBeUndefined();
  });

  it("skips routes without pathname or patternRegex", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            // no pathname, no patternRegex
            isPrerendered: true,
            type: "page",
          },
        ],
      }),
    );

    // Only _astro and catch-all should exist
    expect(manifest.routes).toHaveLength(2);
  });
});

describe("generateManifest — SSR routes", () => {
  it("generates compute routes for non-prerendered pages", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/api/data",
            patternRegex: /^\/api\/data$/,
            isPrerendered: false,
            type: "endpoint",
          },
        ],
        trailingSlash: "ignore",
      }),
    );

    const apiRoute = manifest.routes.find(
      (r) => r.target.kind === "compute" && r.source.includes("api"),
    );
    expect(apiRoute).toBeDefined();
    expect(apiRoute!.target.computeName).toBe("default");
  });

  it("does not generate SSR routes when hasSSR is false", () => {
    const manifest = generateManifest(
      createBaseInput({
        hasSSR: false,
        routes: [
          {
            pathname: "/dynamic",
            patternRegex: /^\/dynamic$/,
            isPrerendered: false,
            type: "page",
          },
        ],
      }),
    );

    const computeRoutes = manifest.routes.filter(
      (r) => r.target.kind === "compute" && r.source.includes("dynamic"),
    );
    expect(computeRoutes).toHaveLength(0);
  });

  it("skips fallback-type routes in SSR section", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/",
            patternRegex: /^\/$/,
            isPrerendered: false,
            type: "fallback",
          },
          {
            pathname: "/real",
            patternRegex: /^\/real$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        trailingSlash: "ignore",
      }),
    );

    // The fallback route should not appear as a compute route
    const computeRoutes = manifest.routes.filter(
      (r) => r.target.kind === "compute",
    );
    // Only /real should be there (plus catch-all fallback)
    const realRoute = computeRoutes.find((r) => r.source.includes("real"));
    expect(realRoute).toBeDefined();
    expect(computeRoutes.filter((r) => r.source === "^/$")).toHaveLength(0);
  });

  it("generates slash redirect for SSR pages with known pathname", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/dashboard",
            patternRegex: /^\/dashboard$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        trailingSlash: "always",
      }),
    );

    const redirect = manifest.routes.find(
      (r) =>
        r.target.kind === "redirect" &&
        r.target.statusCode === 308 &&
        r.source.includes("dashboard"),
    );
    expect(redirect).toBeDefined();
    expect(redirect!.target.targetUri).toBe("/dashboard/");
  });

  it("does not generate slash redirect for SSR endpoints", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            pathname: "/api/health",
            patternRegex: /^\/api\/health$/,
            isPrerendered: false,
            type: "endpoint",
          },
        ],
        trailingSlash: "always",
      }),
    );

    const redirect = manifest.routes.find(
      (r) =>
        r.target.kind === "redirect" &&
        r.target.statusCode === 308 &&
        r.source.includes("health"),
    );
    expect(redirect).toBeUndefined();
  });
});

describe("generateManifest — basePath support", () => {
  it("prepends basePath to all route sources", () => {
    const manifest = generateManifest(
      createBaseInput({
        basePath: "/docs",
        routes: [
          {
            pathname: "/guide",
            patternRegex: /^\/guide$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/guide" }],
        trailingSlash: "ignore",
      }),
    );

    // _astro route should have basePath
    expect(manifest.routes[0].source).toBe("^/docs/_astro/.*$");

    // Static guide route should have basePath
    const guideRoute = manifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("guide"),
    );
    expect(guideRoute).toBeDefined();
    expect(guideRoute!.source.startsWith("^/docs")).toBe(true);
  });

  it("prepends basePath to redirect targetUri", () => {
    const manifest = generateManifest(
      createBaseInput({
        basePath: "/app",
        routes: [
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/about" }],
        trailingSlash: "always",
      }),
    );

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("about"),
    );
    expect(redirect).toBeDefined();
    expect(redirect!.target.targetUri).toBe("/app/about/");
  });
});

describe("generateManifest — error pages (step 6)", () => {
  it("generates 404.html route with statusCode 404", () => {
    const manifest = generateManifest(
      createBaseInput({
        pages: [{ pathname: "/404" }],
      }),
    );

    const errorRoute = manifest.routes.find((r) => r.statusCode === 404);
    expect(errorRoute).toBeDefined();
    expect(errorRoute!.source).toBe("^/404\\.html$");
    expect(errorRoute!.target.kind).toBe("static");
  });

  it("generates 500.html route with statusCode 500", () => {
    const manifest = generateManifest(
      createBaseInput({
        pages: [{ pathname: "/500" }],
      }),
    );

    const errorRoute = manifest.routes.find((r) => r.statusCode === 500);
    expect(errorRoute).toBeDefined();
    expect(errorRoute!.source).toBe("^/500\\.html$");
    expect(errorRoute!.target.kind).toBe("static");
  });

  it("handles trailing slash in page pathname for error pages", () => {
    const manifest = generateManifest(
      createBaseInput({
        pages: [{ pathname: "/404/" }, { pathname: "/500/" }],
      }),
    );

    expect(manifest.routes.find((r) => r.statusCode === 404)).toBeDefined();
    expect(manifest.routes.find((r) => r.statusCode === 500)).toBeDefined();
  });

  it("does not generate error routes for non-error pages", () => {
    const manifest = generateManifest(
      createBaseInput({
        pages: [{ pathname: "/about" }, { pathname: "/blog" }],
      }),
    );

    const errorRoutes = manifest.routes.filter(
      (r) => r.statusCode === 404 || r.statusCode === 500,
    );
    expect(errorRoutes).toHaveLength(0);
  });
});

describe("generateManifest — dynamic routes via patternRegex", () => {
  it("handles dynamic routes with regex capture groups", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            patternRegex: /^\/blog\/([^/]+)$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        trailingSlash: "ignore",
      }),
    );

    const blogRoute = manifest.routes.find(
      (r) => r.target.kind === "compute" && r.source.includes("blog"),
    );
    expect(blogRoute).toBeDefined();
    // Dynamic routes without pathname don't get trailing slash adjustment
    expect(blogRoute!.source).toContain("([^/]+)");
  });

  it("dynamic routes without pathname do not get slash redirects", () => {
    const manifest = generateManifest(
      createBaseInput({
        routes: [
          {
            patternRegex: /^\/users\/([^/]+)$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        trailingSlash: "always",
      }),
    );

    const redirects = manifest.routes.filter(
      (r) => r.target.kind === "redirect" && r.target.statusCode === 308,
    );
    const userRedirect = redirects.find((r) => r.source.includes("users"));
    expect(userRedirect).toBeUndefined();
  });
});
