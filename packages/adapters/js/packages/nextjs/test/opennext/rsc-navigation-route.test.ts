import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: vi.fn((m: any) => m),
}));
import { generateHostingManifest } from "../../src/opennext/createAmplifyBundle.js";
import { makeMockOptions } from "./helpers/mock-options.js";
import { setupManifestMocks } from "./helpers/setup-manifest-mocks.js";

const RSC_CONDITION = {
  operationType: "Header",
  key: "rsc",
  value: "1",
  operation: "Eq",
};

function manifestFor(pages: { routePath: string; destPath: string }[]) {
  return generateHostingManifest(
    makeMockOptions(),
    "default",
    [],
    false,
    pages.map((p) => ({
      ...p,
      sourcePath: `/app/.next/server/app/${p.destPath}`,
    })),
  );
}

describe("OpenNext manifest: RSC requests to prerendered pages", () => {
  beforeEach(() => vi.resetAllMocks());

  it("sends every RSC request to the compute with one rule ahead of the HTML rewrites", () => {
    setupManifestMocks({ config: {} });
    const manifest = manifestFor([
      { routePath: "/about", destPath: "about.html" },
      { routePath: "/blog/hello", destPath: "blog/hello.html" },
    ]);

    const rscRules = manifest.routes.filter((r) => r.condition);
    expect(rscRules).toHaveLength(1);
    const [rsc] = rscRules;
    expect(rsc).toMatchObject({
      methods: ["GET", "HEAD"],
      condition: RSC_CONDITION,
      target: { kind: "compute", computeName: "default" },
    });
    const rscIdx = manifest.routes.indexOf(rsc);
    for (const uri of ["/about.html", "/blog/hello.html"]) {
      const htmlIdx = manifest.routes.findIndex(
        (r) => r.target?.kind === "rewrite" && r.target.targetUri === uri,
      );
      expect(htmlIdx).toBeGreaterThan(rscIdx);
      expect(manifest.routes[htmlIdx].condition).toBeUndefined();
    }
    const source = new RegExp(rsc.source);
    expect(source.test("/about")).toBe(true);
    expect(source.test("/blog/hello")).toBe(true);
    expect(source.test("/_next/static/chunks/a.js")).toBe(false);
    expect(source.test("/_next/image")).toBe(false);
  });

  it("adds no RSC rule without prerendered pages", () => {
    setupManifestMocks({ config: {} });
    const manifest = manifestFor([]);
    expect(manifest.routes.some((r) => r.condition)).toBe(false);
  });

  it.each([
    { config: {}, url: "/" },
    { config: { trailingSlash: true }, url: "/" },
    { config: { basePath: "/docs" }, url: "/docs" },
    { config: { basePath: "/docs", trailingSlash: true }, url: "/docs/" },
  ])(
    "matches the root page's own URL $url with config $config",
    ({ config, url }) => {
      setupManifestMocks({ config });
      const manifest = manifestFor([
        { routePath: "/", destPath: "index.html" },
      ]);
      const prefix = (config as { basePath?: string }).basePath ?? "";
      const html = manifest.routes.find(
        (r) =>
          r.target?.kind === "rewrite" &&
          r.target.targetUri === `${prefix}/index.html`,
      )!;
      const rsc = manifest.routes.find((r) => r.condition)!;
      expect(rsc.condition).toEqual(RSC_CONDITION);
      for (const route of [rsc, html]) {
        expect(new RegExp(route.source).test(url)).toBe(true);
      }
    },
  );
});
