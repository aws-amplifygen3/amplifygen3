import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateHostingManifest } from "../../src/opennext/adapter/manifest_generator.js";
import { prerenderArtifactDenyRoutes } from "../../src/opennext/adapter/route_transformer.js";

describe("prerenderArtifactDenyRoutes", () => {
  it("sends each prerendered file's own URL to the compute", () => {
    const routes = prerenderArtifactDenyRoutes(
      ["secret.html", "docs/faq.html"],
      "",
      "default",
    );

    expect(routes).toEqual([
      {
        source: "^/(?!_next/).+\\.(?:html)/?$",
        target: { kind: "compute", computeName: "default" },
      },
    ]);
  });

  it("keeps the file URL under basePath", () => {
    const routes = prerenderArtifactDenyRoutes(
      ["secret.html"],
      "/docs",
      "default",
    );

    expect(routes.map((r) => r.source)).toEqual([
      "^/docs/(?!_next/).+\\.(?:html)/?$",
    ]);
  });

  it("emits nothing when there are no prerendered files", () => {
    expect(prerenderArtifactDenyRoutes([], "", "default")).toEqual([]);
  });

  it("uses one route however many files there are", () => {
    const filenames = Array.from({ length: 2000 }, (_, i) => `page-${i}.html`);

    expect(prerenderArtifactDenyRoutes(filenames, "", "default")).toHaveLength(
      1,
    );
  });
});

describe("prerenderArtifactDenyRoutes pattern size", () => {
  // The router rejects a pattern whose compiled program passes 64 KiB, which a list of
  // about 30 long file names already does, so the route must not grow with the files.
  it("keeps one short pattern however long the file names are", () => {
    const filenames = Array.from(
      { length: 120 },
      (_, i) => `${"long-segment-".repeat(8)}${i}.html`,
    );

    const routes = prerenderArtifactDenyRoutes(filenames, "", "default");

    expect(routes).toHaveLength(1);
    expect(routes[0].source.length).toBeLessThan(100);
  });
});

describe("OpenNext hosting manifest", () => {
  function manifestFor(basePath = "") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opennext-artifacts-"));
    fs.mkdirSync(path.join(dir, ".next"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".next", "required-server-files.json"),
      JSON.stringify({ config: { basePath } }),
    );
    try {
      return generateHostingManifest(
        { appBuildOutputPath: dir, appPath: dir } as never,
        "default",
        [],
        false,
        [
          { routePath: "/", sourcePath: "unused", destPath: "index.html" },
          { routePath: "/about", sourcePath: "unused", destPath: "about.html" },
        ],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("sends each prerendered file's own URL to the compute", () => {
    const sources = manifestFor().routes.map((r) => r.source);

    expect(sources).toContain("^/(?!_next/).+\\.(?:html)/?$");
  });

  it("places the file route after the prerender rewrites and just before the catch-all", () => {
    const routes = manifestFor().routes;
    const lastRewrite = routes.findLastIndex(
      (r) => r.target.kind === "rewrite",
    );
    const fileRoutes = routes.findIndex(
      (r) => r.source === "^/(?!_next/).+\\.(?:html)/?$",
    );
    const catchAll = routes.findIndex((r) => r.source === "^/.*$");

    expect(fileRoutes).toBeGreaterThan(lastRewrite);
    expect(fileRoutes).toBe(catchAll - 1);
  });

  it("keeps every prerender rewrite on a compute fallback", () => {
    const rewrites = manifestFor().routes.filter(
      (r) => r.target.kind === "rewrite",
    );

    expect(rewrites).toHaveLength(2);
    for (const rewrite of rewrites) {
      expect(rewrite.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });
    }
  });
});
