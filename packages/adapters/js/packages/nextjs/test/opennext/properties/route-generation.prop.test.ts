import { describe, it, expect, vi, beforeEach } from "vitest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";

vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from "node:fs";
import {
  createSlashRedirect,
  generateHostingManifest,
  toRegex,
} from "../../../src/opennext/createAmplifyBundle.js";
import { makeMockOptions } from "../helpers/mock-options.js";

describe("Generated manifest passes schema validation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const routeSets: { name: string; manifest: Record<string, string> }[] = [
    { name: "empty routes", manifest: {} },
    {
      name: "single API route",
      manifest: { "/api/hello/route": "/api/hello" },
    },
    {
      name: "single dynamic page",
      manifest: { "/blog/[slug]/page": "/blog/[slug]" },
    },
    {
      name: "API + dynamic + static",
      manifest: {
        "/api/users/route": "/api/users",
        "/posts/[id]/page": "/posts/[id]",
        "/about/page": "/about",
      },
    },
    {
      name: "catch-all route",
      manifest: { "/docs/[...slug]/page": "/docs/[...slug]" },
    },
    {
      name: "optional catch-all",
      manifest: { "/shop/[[...path]]/page": "/shop/[[...path]]" },
    },
    {
      name: "multiple API routes",
      manifest: {
        "/api/hello/route": "/api/hello",
        "/api/users/route": "/api/users",
        "/api/posts/[id]/route": "/api/posts/[id]",
      },
    },
  ];

  for (const { name, manifest } of routeSets) {
    it(`should produce a valid manifest with ${name}`, () => {
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("app-path-routes-manifest.json")) return true;
        if (filePath.includes("required-server-files.json")) return false;
        return false;
      });

      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        if (String(p).includes("app-path-routes-manifest.json")) {
          return JSON.stringify(manifest);
        }
        return "";
      });

      const options = makeMockOptions();
      const result = generateHostingManifest(options, "default");
      expect(() => validateHostingManifest(result)).not.toThrow();
      expect(result.version).toBe(1);
      expect(result.compute["default"]).toBeDefined();
      expect(result.staticAssets).toBe("static");
    });
  }
});

describe("BasePath is prepended to static route pattern", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const basePaths = ["/app", "/mysite", "/v2", "/deep/nested/path"];

  for (const basePath of basePaths) {
    it(`should prepend basePath "${basePath}" to static route source`, () => {
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("app-path-routes-manifest.json")) return false;
        if (filePath.includes("required-server-files.json")) return true;
        return false;
      });

      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        if (String(p).includes("required-server-files.json")) {
          return JSON.stringify({ config: { basePath } });
        }
        return "";
      });

      const options = makeMockOptions();
      const result = generateHostingManifest(options, "default");
      const staticRoute = result.routes.find((r) =>
        r.source.includes("_next/static"),
      );

      expect(staticRoute).toBeDefined();
      expect(staticRoute!.source).toBe(`^${basePath}/_next/static/.*$`);
      expect((staticRoute!.target as any).cacheControl).toBe(
        "public, max-age=31536000, immutable",
      );
    });
  }
});

describe("API and dynamic routes produce compute targets", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const apiAndDynamicCases = [
    {
      name: "API route /api/hello",
      manifest: { "/api/hello/route": "/api/hello" },
      expectedComputeRouteCount: 1,
    },
    {
      name: "dynamic page /blog/[slug]",
      manifest: { "/blog/[slug]/page": "/blog/[slug]" },
      expectedComputeRouteCount: 1,
    },
    {
      name: "multiple API routes",
      manifest: {
        "/api/hello/route": "/api/hello",
        "/api/users/route": "/api/users",
      },
      expectedComputeRouteCount: 2,
    },
    {
      name: "API + dynamic mixed",
      manifest: {
        "/api/data/route": "/api/data",
        "/posts/[id]/page": "/posts/[id]",
        "/about/page": "/about",
      },
      // 3 compute routes: /api/data (API), /posts/[id] (dynamic), and /about (static page also gets a compute route)
      expectedComputeRouteCount: 3,
    },
    {
      name: "catch-all dynamic route",
      manifest: { "/docs/[...slug]/page": "/docs/[...slug]" },
      expectedComputeRouteCount: 1,
    },
  ];

  for (const {
    name,
    manifest,
    expectedComputeRouteCount,
  } of apiAndDynamicCases) {
    it(`should produce compute targets for ${name}`, () => {
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("app-path-routes-manifest.json")) return true;
        if (filePath.includes("required-server-files.json")) return false;
        return false;
      });

      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        if (String(p).includes("app-path-routes-manifest.json")) {
          return JSON.stringify(manifest);
        }
        return "";
      });

      const options = makeMockOptions();
      const result = generateHostingManifest(options, "default");

      const computeRoutes = result.routes.filter(
        (r) => r.target?.kind === "compute",
      );
      expect(computeRoutes).toHaveLength(expectedComputeRouteCount);

      for (const route of computeRoutes) {
        expect(route.target).toMatchObject({
          kind: "compute",
          computeName: "default",
        });
        expect(() => new RegExp(route.source)).not.toThrow();
      }
    });
  }
});

describe("Dynamic segment regex correctness", () => {
  const cases = [
    {
      name: "single dynamic segment [id]",
      routePath: "/posts/[id]",
      shouldMatch: ["/posts/123", "/posts/abc"],
      shouldNotMatch: ["/other/123"],
    },
    {
      name: "multiple dynamic segments [category]/[id]",
      routePath: "/shop/[category]/[id]",
      shouldMatch: ["/shop/electronics/42"],
      shouldNotMatch: ["/shop/electronics"],
    },
    {
      name: "catch-all [...slug]",
      routePath: "/docs/[...slug]",
      shouldMatch: ["/docs/a/b/c", "/docs/intro"],
      shouldNotMatch: [],
    },
    {
      name: "optional catch-all [[...path]]",
      routePath: "/app/[[...path]]",
      shouldMatch: ["/app/", "/app/a/b"],
      shouldNotMatch: [],
    },
    {
      name: "static route /about",
      routePath: "/about",
      shouldMatch: ["/about"],
      shouldNotMatch: ["/other"],
    },
    {
      name: "nested dynamic /users/[userId]/posts/[postId]",
      routePath: "/users/[userId]/posts/[postId]",
      shouldMatch: ["/users/1/posts/2"],
      shouldNotMatch: ["/users/1"],
    },
  ];

  for (const { name, routePath, shouldMatch, shouldNotMatch } of cases) {
    describe(name, () => {
      it("should produce a valid regex", () => {
        const regex = toRegex(routePath);
        expect(() => new RegExp(regex)).not.toThrow();
      });

      for (const url of shouldMatch) {
        it(`should match "${url}"`, () => {
          const regex = new RegExp(toRegex(routePath));
          expect(regex.test(url)).toBe(true);
        });
      }

      for (const url of shouldNotMatch) {
        it(`should not match "${url}"`, () => {
          const regex = new RegExp(toRegex(routePath));
          expect(regex.test(url)).toBe(false);
        });
      }
    });
  }
});

describe("trailingSlash false redirect rejects double-slash paths", () => {
  const staticRoutes = ["/about", "/contact", "/pricing", "/docs/intro"];

  for (const routePath of staticRoutes) {
    describe(`route "${routePath}"`, () => {
      it("redirect source should match the path with a trailing slash", () => {
        const redirect = createSlashRedirect(routePath, "", false);
        const regex = new RegExp(redirect.source);
        expect(regex.test(`${routePath}/`)).toBe(true);
      });

      it("redirect source should NOT match double-slash path", () => {
        const redirect = createSlashRedirect(routePath, "", false);
        const regex = new RegExp(redirect.source);
        expect(regex.test(`${routePath}//`)).toBe(false);
      });

      it("redirect source should NOT match triple-slash path", () => {
        const redirect = createSlashRedirect(routePath, "", false);
        const regex = new RegExp(redirect.source);
        expect(regex.test(`${routePath}///`)).toBe(false);
      });

      it("redirect target should strip the trailing slash", () => {
        const redirect = createSlashRedirect(routePath, "", false);
        expect(redirect.target).toMatchObject({
          kind: "redirect",
          statusCode: 308,
          targetUri: routePath,
        });
      });
    });
  }

  it("createSlashRedirect with trailingSlash false produces regex that rejects double slashes", () => {
    const redirect = createSlashRedirect("/about", "", false);
    const regex = new RegExp(redirect.source);
    expect(regex.test("/about/")).toBe(true);
    expect(regex.test("/about//")).toBe(false);
  });
});
