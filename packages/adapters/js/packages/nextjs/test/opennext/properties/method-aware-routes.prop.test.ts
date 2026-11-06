import { describe, it, expect, vi, beforeEach } from "vitest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";

vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from "node:fs";
import { generateHostingManifest } from "../../../src/opennext/createAmplifyBundle.js";
import { makeMockOptions } from "../helpers/mock-options.js";
import type { PrerenderedPageInfo } from "../../../src/opennext/createAmplifyBundle.js";

describe("Prerendered pages emit GET/HEAD static + POST compute pair", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("should emit methods: [GET, HEAD] on the rewrite route and methods: [POST] on the companion compute route", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue("");

    const options = makeMockOptions();
    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/",
        sourcePath: ".next/server/app/index.html",
        destPath: "index.html",
      },
      {
        routePath: "/about",
        sourcePath: ".next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    for (const page of prerenderedPages) {
      const rewriteRoute = result.routes.find(
        (r) =>
          r.target?.kind === "rewrite" &&
          (r.target as any).targetUri?.includes(page.destPath),
      );
      expect(rewriteRoute).toBeDefined();
      expect(rewriteRoute!.methods).toEqual(["GET", "HEAD"]);
      expect(rewriteRoute!.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });

      const rewriteIdx = result.routes.indexOf(rewriteRoute!);
      const postRoute = result.routes[rewriteIdx + 1];
      expect(postRoute).toBeDefined();
      expect(postRoute.source).toBe(rewriteRoute!.source);
      expect(postRoute.methods).toEqual(["POST"]);
      expect(postRoute.target).toEqual({
        kind: "compute",
        computeName: "default",
      });
      expect(postRoute.fallback).toBeUndefined();
    }
  });

  it("should produce a valid manifest with method-constrained routes", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue("");

    const options = makeMockOptions();
    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/",
        sourcePath: ".next/server/app/index.html",
        destPath: "index.html",
      },
    ];

    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    expect(() => validateHostingManifest(result)).not.toThrow();
  });
});

describe("Static assets remain method-unconstrained", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("should NOT add methods to the /_next/static/* route", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue("");

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const staticRoute = result.routes.find((r) =>
      r.source.includes("_next/static"),
    );
    expect(staticRoute).toBeDefined();
    expect(staticRoute!.methods).toBeUndefined();
  });

  it("should NOT add methods to the catch-all fallback route", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue("");

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const catchAll = result.routes[result.routes.length - 1];
    expect(catchAll.source).toBe("^/.*$");
    expect(catchAll.methods).toBeUndefined();
  });
});

describe("Dynamic/SSR pages remain unchanged", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("should NOT add methods to dynamic compute routes", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      if (String(p).includes("app-path-routes-manifest.json")) return true;
      return false;
    });
    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      if (String(p).includes("app-path-routes-manifest.json")) {
        return JSON.stringify({
          "/blog/[slug]/page": "/blog/[slug]",
          "/api/hello/route": "/api/hello",
        });
      }
      return "";
    });

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const dynamicRoutes = result.routes.filter(
      (r) =>
        r.target?.kind === "compute" &&
        (r.source.includes("slug") || r.source.includes("api")),
    );
    expect(dynamicRoutes.length).toBeGreaterThan(0);
    for (const route of dynamicRoutes) {
      expect(route.methods).toBeUndefined();
    }
  });

  it("should NOT add methods to non-prerendered static page compute routes", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      if (String(p).includes("app-path-routes-manifest.json")) return true;
      return false;
    });
    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      if (String(p).includes("app-path-routes-manifest.json")) {
        return JSON.stringify({ "/contact/page": "/contact" });
      }
      return "";
    });

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const contactRoute = result.routes.find(
      (r) => r.target?.kind === "compute" && r.source.includes("contact"),
    );
    expect(contactRoute).toBeDefined();
    expect(contactRoute!.methods).toBeUndefined();
  });
});

describe("POST companion route precedes catch-all", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("should place POST compute routes before the catch-all fallback", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue("");

    const options = makeMockOptions();
    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/",
        sourcePath: ".next/server/app/index.html",
        destPath: "index.html",
      },
      {
        routePath: "/about",
        sourcePath: ".next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    const catchAllIdx = result.routes.findIndex((r) => r.source === "^/.*$");
    const postRoutes = result.routes.filter(
      (r) => r.methods?.includes("POST") && r.target?.kind === "compute",
    );

    expect(postRoutes.length).toBe(2);
    for (const route of postRoutes) {
      expect(result.routes.indexOf(route)).toBeLessThan(catchAllIdx);
    }
  });
});
