import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateHostingManifest } from "../../src/opennext/adapter/manifest_generator.js";
import { makeMockOptions } from "./helpers/mock-options.js";

describe("generateHostingManifest — public/ filesystem routing", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    while (createdDirs.length > 0) {
      fs.rmSync(createdDirs.pop()!, { recursive: true, force: true });
    }
  });

  function scaffoldApp(opts: {
    publicFiles?: string[];
    appPathRoutes?: Record<string, string>;
    pagesManifest?: Record<string, string>;
    routesManifest?: object;
    config?: object;
  }): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opennext-public-"));
    createdDirs.push(dir);
    const nextDir = path.join(dir, ".next");
    fs.mkdirSync(nextDir, { recursive: true });
    fs.writeFileSync(
      path.join(nextDir, "required-server-files.json"),
      JSON.stringify({ config: opts.config ?? {} }),
    );
    if (opts.appPathRoutes) {
      fs.writeFileSync(
        path.join(nextDir, "app-path-routes-manifest.json"),
        JSON.stringify(opts.appPathRoutes),
      );
    }
    if (opts.pagesManifest) {
      const serverDir = path.join(nextDir, "server");
      fs.mkdirSync(serverDir, { recursive: true });
      fs.writeFileSync(
        path.join(serverDir, "pages-manifest.json"),
        JSON.stringify(opts.pagesManifest),
      );
    }
    if (opts.routesManifest) {
      fs.writeFileSync(
        path.join(nextDir, "routes-manifest.json"),
        JSON.stringify(opts.routesManifest),
      );
    }
    for (const file of opts.publicFiles ?? []) {
      const abs = path.join(dir, "public", ...file.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, "x");
    }
    return dir;
  }

  const manifestFor = (dir: string) =>
    generateHostingManifest(
      makeMockOptions({ appPath: dir, appBuildOutputPath: dir }),
      "default",
    );

  const indexOfSource = (
    manifest: { routes: { source: string }[] },
    source: string,
  ) => manifest.routes.findIndex((r) => r.source === source);

  it("serves a public/ file ahead of a matching dynamic route", () => {
    const dir = scaffoldApp({
      publicFiles: ["blog/press-kit.pdf"],
      appPathRoutes: { "/blog/[slug]/page": "/blog/[slug]" },
    });

    const manifest = manifestFor(dir);
    const publicIdx = indexOfSource(manifest, "^/blog/press-kit\\.pdf$");
    const dynamicIdx = manifest.routes.findIndex(
      (r) =>
        r.target?.kind === "compute" &&
        r.source.includes("blog") &&
        r.source !== "^/.*$",
    );

    expect(publicIdx).toBeGreaterThanOrEqual(0);
    expect(dynamicIdx).toBeGreaterThanOrEqual(0);
    expect(publicIdx).toBeLessThan(dynamicIdx);

    const publicRoute = manifest.routes[publicIdx];
    expect(publicRoute.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
    expect(publicRoute.methods).toEqual(["GET", "HEAD"]);
  });

  it("serves public/ files with a browser-revalidating, shared-cacheable Cache-Control", () => {
    const dir = scaffoldApp({ publicFiles: ["logo.svg"] });

    const manifest = manifestFor(dir);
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
    const dir = scaffoldApp({ publicFiles: [fileName] });

    const manifest = manifestFor(dir);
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
    // public/b is a symlink to public/a; the copy side copies files under both
    // names, so both must get routes (the walk must not dedup sibling aliases).
    const dir = scaffoldApp({});
    const pub = path.join(dir, "public");
    fs.mkdirSync(path.join(pub, "a"), { recursive: true });
    fs.writeFileSync(path.join(pub, "a", "x.png"), "x");
    fs.symlinkSync("a", path.join(pub, "b"));

    const manifest = manifestFor(dir);
    const sources = manifest.routes.map((r) => r.source);
    expect(sources).toContain("^/a/x\\.png$");
    expect(sources).toContain("^/b/x\\.png$");
  });

  it("serves a public/ file ahead of a fallback rewrite", () => {
    const dir = scaffoldApp({
      publicFiles: ["logo.svg"],
      routesManifest: {
        rewrites: {
          beforeFiles: [],
          afterFiles: [],
          fallback: [
            {
              source: "/:path*",
              destination: "https://legacy.example.com/:path*",
              regex: "^/.*$",
            },
          ],
        },
      },
    });

    const manifest = manifestFor(dir);
    const logoIdx = indexOfSource(manifest, "^/logo\\.svg$");
    const fallbackIdx = manifest.routes.findIndex(
      (r) => r.source === "^/.*$" && r.target?.kind === "compute",
    );

    expect(logoIdx).toBeGreaterThanOrEqual(0);
    expect(fallbackIdx).toBeGreaterThanOrEqual(0);
    expect(logoIdx).toBeLessThan(fallbackIdx);
  });

  it("serves a public/ file ahead of an afterFiles rewrite", () => {
    const dir = scaffoldApp({
      publicFiles: ["logo.svg"],
      routesManifest: {
        rewrites: {
          beforeFiles: [],
          afterFiles: [
            {
              source: "/:path*",
              destination: "/proxied/:path*",
              regex: "^/.*$",
            },
          ],
          fallback: [],
        },
      },
    });

    const manifest = manifestFor(dir);
    const logoIdx = indexOfSource(manifest, "^/logo\\.svg$");
    const afterFilesIdx = manifest.routes.findIndex(
      (r) => r.source === "^/.*$" && r.target?.kind === "compute",
    );

    expect(logoIdx).toBeGreaterThanOrEqual(0);
    expect(afterFilesIdx).toBeGreaterThanOrEqual(0);
    expect(logoIdx).toBeLessThan(afterFilesIdx);
  });

  it("keeps public/ routes behind redirects and beforeFiles rewrites", () => {
    const dir = scaffoldApp({
      publicFiles: ["logo.svg"],
      routesManifest: {
        redirects: [
          {
            source: "/old",
            destination: "/new",
            regex: "^/old$",
            statusCode: 308,
          },
        ],
        rewrites: {
          beforeFiles: [{ source: "/bf", destination: "/x", regex: "^/bf$" }],
          afterFiles: [],
          fallback: [],
        },
      },
    });

    const manifest = manifestFor(dir);
    const logoIdx = indexOfSource(manifest, "^/logo\\.svg$");
    const redirectIdx = manifest.routes.findIndex(
      (r) => r.source === "^/old$" && r.target?.kind === "redirect",
    );
    const beforeFilesIdx = manifest.routes.findIndex(
      (r) => r.source === "^/bf$" && r.target?.kind === "compute",
    );

    expect(logoIdx).toBeGreaterThanOrEqual(0);
    expect(redirectIdx).toBeGreaterThanOrEqual(0);
    expect(beforeFilesIdx).toBeGreaterThanOrEqual(0);
    expect(redirectIdx).toBeLessThan(logoIdx);
    expect(beforeFilesIdx).toBeLessThan(logoIdx);
  });

  it("does not emit a public route an app page already owns", () => {
    const dir = scaffoldApp({
      publicFiles: ["about"],
      appPathRoutes: { "/about/page": "/about" },
    });

    const manifest = manifestFor(dir);
    const publicStaticAbout = manifest.routes.filter(
      (r) => r.source === "^/about$" && r.target?.kind === "static",
    );
    expect(publicStaticAbout).toHaveLength(0);
  });

  it("does not emit a public route a pages-router SSR page already owns", () => {
    const dir = scaffoldApp({
      publicFiles: ["dashboard"],
      pagesManifest: {
        "/dashboard": "pages/dashboard.js",
        "/_app": "pages/_app.js",
        "/_document": "pages/_document.js",
        "/_error": "pages/_error.js",
      },
    });

    const manifest = manifestFor(dir);
    const publicStaticDashboard = manifest.routes.filter(
      (r) => r.source === "^/dashboard$" && r.target?.kind === "static",
    );
    expect(publicStaticDashboard).toHaveLength(0);
  });

  it("does not emit a public route a pages-router API route already owns", () => {
    const dir = scaffoldApp({
      publicFiles: ["api/hello"],
      pagesManifest: { "/api/hello": "pages/api/hello.js" },
    });

    const manifest = manifestFor(dir);
    const publicStaticApi = manifest.routes.filter(
      (r) => r.source === "^/api/hello$" && r.target?.kind === "static",
    );
    expect(publicStaticApi).toHaveLength(0);
  });

  it("still serves a public/ file when a dynamic pages-router route would match", () => {
    const dir = scaffoldApp({
      publicFiles: ["blog/press-kit.pdf"],
      pagesManifest: { "/blog/[slug]": "pages/blog/[slug].js" },
    });

    const manifest = manifestFor(dir);
    const publicRoute = manifest.routes.find(
      (r) => r.source === "^/blog/press-kit\\.pdf$",
    );
    expect(publicRoute?.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
  });

  it("prepends basePath to the public route source", () => {
    const dir = scaffoldApp({
      publicFiles: ["logo.svg"],
      config: { basePath: "/docs" },
    });

    const manifest = manifestFor(dir);
    const logo = manifest.routes.find((r) => r.source.includes("logo\\.svg"));
    expect(logo?.source).toBe("^/docs/logo\\.svg$");
  });

  it("emits no public routes when public/ is absent", () => {
    const dir = scaffoldApp({ publicFiles: [] });
    const manifest = manifestFor(dir);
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
    const dir = scaffoldApp({ publicFiles: ["real-logo.svg"] });
    const publicDir = path.join(dir, "public");
    fs.symlinkSync(
      path.join(publicDir, "real-logo.svg"),
      path.join(publicDir, "logo.svg"),
    );

    const manifest = manifestFor(dir);
    const symlinked = manifest.routes.find((r) => r.source === "^/logo\\.svg$");
    expect(symlinked?.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
  });

  it("does not recurse into a directory symlink that points at an ancestor", () => {
    const dir = scaffoldApp({ publicFiles: ["logo.svg"] });
    const publicDir = path.join(dir, "public");
    fs.mkdirSync(path.join(publicDir, "sub"));
    fs.symlinkSync(publicDir, path.join(publicDir, "sub", "loop"));

    const manifest = manifestFor(dir);
    expect(
      manifest.routes.find((r) => r.source === "^/logo\\.svg$"),
    ).toBeDefined();
    expect(manifest.routes.some((r) => r.source.includes("loop"))).toBe(false);
  });

  it("routes files under a followed directory symlink, agreeing with the copy side", () => {
    const dir = scaffoldApp({ publicFiles: ["placeholder.txt"] });
    const external = fs.mkdtempSync(path.join(os.tmpdir(), "opennext-ext-"));
    createdDirs.push(external);
    fs.writeFileSync(path.join(external, "brochure.pdf"), "x");
    fs.symlinkSync(external, path.join(dir, "public", "docs"));

    const manifest = manifestFor(dir);
    expect(
      manifest.routes.find((r) => r.source === "^/docs/brochure\\.pdf$"),
    ).toBeDefined();
  });
});
