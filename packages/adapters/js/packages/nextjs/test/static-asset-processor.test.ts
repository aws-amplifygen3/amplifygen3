import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  processStaticAssets,
  copyPublicAssets,
} from "../src/static-asset-processor.js";
import type { AdapterOutputs } from "../src/types.js";

describe("processStaticAssets", () => {
  let tempDir: string;
  let distDir: string;
  let outputDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "static-asset-processor-"),
    );
    distDir = path.join(tempDir, ".next");
    outputDir = path.join(tempDir, "output", "static");
    await fsp.mkdir(distDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("copies static files to the output directory", async () => {
    const srcFile = path.join(tempDir, "chunk-abc.js");
    await fsp.writeFile(srcFile, "console.log('chunk');");

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [],
      staticFiles: [
        {
          type: "STATIC_FILE",
          id: "static-1",
          filePath: srcFile,
          pathname: "/_next/static/chunks/chunk-abc.js",
          immutableHash: "abc123",
        },
      ],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(1);
    const destFile = path.join(
      outputDir,
      "_next",
      "static",
      "chunks",
      "chunk-abc.js",
    );
    expect(fs.existsSync(destFile)).toBe(true);
    expect(fs.readFileSync(destFile, "utf-8")).toBe("console.log('chunk');");
  });

  it("refuses to copy a static file whose real path escapes the repo root", async () => {
    // The static file lives under a .next directory symlink that resolves
    // outside the repo. fs.copyFile would dereference it and inline an external
    // file into .amplify/static; the Stage-0 scan skips .next dir symlinks, so the
    // copy-site repo-root guard must catch it.
    const outsideDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "static-asset-external-"),
    );
    await fsp.writeFile(
      path.join(outsideDir, "secret.js"),
      "// exfiltrated secret\n",
    );

    // .next/node_modules/pkg-hash -> <external> (a directory outside the repo).
    const distNm = path.join(distDir, "node_modules");
    await fsp.mkdir(distNm, { recursive: true });
    await fsp.symlink(outsideDir, path.join(distNm, "pkg-hash"));

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [],
      staticFiles: [
        {
          type: "STATIC_FILE",
          id: "static-escape",
          filePath: path.join(distNm, "pkg-hash", "secret.js"),
          pathname: "/_next/static/chunks/secret.js",
          immutableHash: "abc123",
        },
      ],
    };

    await expect(
      processStaticAssets(outputs, distDir, outputDir, "", tempDir),
    ).rejects.toThrow(/resolves outside the repo/);

    expect(
      fs.existsSync(
        path.join(outputDir, "_next", "static", "chunks", "secret.js"),
      ),
    ).toBe(false);

    await fsp.rm(outsideDir, { recursive: true, force: true });
  });

  it("refuses to copy a prerendered page whose real path escapes the repo root", async () => {
    const outsideDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "prerender-external-"),
    );
    await fsp.writeFile(
      path.join(outsideDir, "leak.html"),
      "<html>secret</html>",
    );

    const distNm = path.join(distDir, "node_modules");
    await fsp.mkdir(distNm, { recursive: true });
    await fsp.symlink(outsideDir, path.join(distNm, "pkg-hash"));

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-escape",
          pathname: "/about",
          parentOutputId: "app-page-about",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: path.join(distNm, "pkg-hash", "leak.html"),
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    await expect(
      processStaticAssets(outputs, distDir, outputDir, "", tempDir),
    ).rejects.toThrow(/resolves outside the repo/);

    expect(fs.existsSync(path.join(outputDir, "about.html"))).toBe(false);

    await fsp.rm(outsideDir, { recursive: true, force: true });
  });

  it("skips static files that do not exist on disk", async () => {
    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [],
      staticFiles: [
        {
          type: "STATIC_FILE",
          id: "static-missing",
          filePath: path.join(tempDir, "missing.js"),
          pathname: "/_next/static/missing.js",
          immutableHash: undefined,
        },
      ],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(0);
  });

  it("copies fully static prerendered pages as HTML", async () => {
    const htmlFile = path.join(tempDir, "about.html");
    await fsp.writeFile(htmlFile, "<html>About</html>");

    const outputs: AdapterOutputs = {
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
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(1);
    const destFile = path.join(outputDir, "about.html");
    expect(fs.existsSync(destFile)).toBe(true);
    expect(fs.readFileSync(destFile, "utf-8")).toBe("<html>About</html>");
  });

  it("names a prerendered route handler by its content type and skips unknown types", async () => {
    const png = path.join(tempDir, "og.body");
    const pdf = path.join(tempDir, "brochure.body");
    await fsp.writeFile(png, "png-bytes");
    await fsp.writeFile(pdf, "pdf-bytes");
    const prerender = (pathname: string, filePath: string, ct: string) =>
      ({
        type: "PRERENDER",
        id: pathname,
        pathname,
        parentOutputId: pathname,
        groupId: 1,
        config: {},
        fallback: {
          filePath,
          initialRevalidate: false,
          initialHeaders: { "content-type": ct },
        },
      }) as any;
    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        prerender("/lab/opengraph-image", png, "image/png"),
        prerender("/brochure", pdf, "application/pdf"),
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(1);
    expect(
      fs.existsSync(path.join(outputDir, "lab", "opengraph-image.png")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(outputDir, "lab", "opengraph-image.html")),
    ).toBe(false);
    expect(
      fs.readdirSync(outputDir).some((f) => f.startsWith("brochure")),
    ).toBe(false);
  });

  it("lets a public file share the URL of a same-named prerendered route", async () => {
    // app/robots.ts prerenders to static/robots.txt. public/robots.txt serves
    // the same URL, so it is skipped rather than reported as a shadow.
    const body = path.join(tempDir, "robots.body");
    await fsp.writeFile(body, "generated-robots");
    const publicDir = path.join(tempDir, "public");
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, "robots.txt"), "public-robots");
    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "/robots.txt",
          pathname: "/robots.txt",
          parentOutputId: "/robots.txt",
          groupId: 1,
          config: {},
          fallback: {
            filePath: body,
            initialRevalidate: false,
            initialHeaders: { "content-type": "text/plain" },
          },
        } as any,
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );
    expect(result.prerenderedHtmlPaths.size).toBe(0);
    await copyPublicAssets(
      tempDir,
      outputDir,
      "",
      result.prerenderedHtmlPaths,
      new Set(["/robots.txt"]),
    );
    expect(fs.readFileSync(path.join(outputDir, "robots.txt"), "utf-8")).toBe(
      "generated-robots",
    );
  });

  it("copies root prerendered page as index.html", async () => {
    const htmlFile = path.join(tempDir, "index.html");
    await fsp.writeFile(htmlFile, "<html>Home</html>");

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-root",
          pathname: "/",
          parentOutputId: "app-page-root",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(1);
    const destFile = path.join(outputDir, "index.html");
    expect(fs.existsSync(destFile)).toBe(true);
  });

  it("skips prerenders with revalidation (ISR)", async () => {
    const htmlFile = path.join(tempDir, "isr.html");
    await fsp.writeFile(htmlFile, "<html>ISR</html>");

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-isr",
          pathname: "/isr",
          parentOutputId: "app-page-isr",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: 60,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(0);
  });

  it("skips partially static prerenders", async () => {
    const htmlFile = path.join(tempDir, "ppr.html");
    await fsp.writeFile(htmlFile, "<html>PPR</html>");

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-ppr",
          pathname: "/ppr",
          parentOutputId: "app-page-ppr",
          groupId: 1,
          config: { renderingMode: "PARTIALLY_STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(0);
  });

  it("skips prerenders with postponed state (PPR)", async () => {
    const htmlFile = path.join(tempDir, "postponed.html");
    await fsp.writeFile(htmlFile, "<html>Postponed</html>");

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-postponed",
          pathname: "/postponed",
          parentOutputId: "app-page-postponed",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: "some-state",
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(0);
  });

  it("skips prerenders with internal pathnames (starting with /_)", async () => {
    const htmlFile = path.join(tempDir, "internal.html");
    await fsp.writeFile(htmlFile, "<html>Internal</html>");

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-internal",
          pathname: "/_not-found",
          parentOutputId: "app-page-not-found",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(0);
  });

  it("skips prerenders with user-defined cache tags", async () => {
    const htmlFile = path.join(tempDir, "tagged.html");
    await fsp.writeFile(htmlFile, "<html>Tagged</html>");

    const metaDir = path.join(distDir, "server", "app");
    await fsp.mkdir(metaDir, { recursive: true });
    await fsp.writeFile(
      path.join(metaDir, "tagged-page.meta"),
      JSON.stringify({
        headers: {
          "x-next-cache-tags":
            "_N_T_/layout,_N_T_/tagged-page/page,_N_T_/tagged-page,my-tag",
        },
      }),
    );

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-tagged",
          pathname: "/tagged-page",
          parentOutputId: "app-page-tagged",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(0);
  });

  it("copies prerenders with only internal cache tags (no user tags)", async () => {
    const htmlFile = path.join(tempDir, "no-user-tags.html");
    await fsp.writeFile(htmlFile, "<html>No User Tags</html>");

    const metaDir = path.join(distDir, "server", "app");
    await fsp.mkdir(metaDir, { recursive: true });
    await fsp.writeFile(
      path.join(metaDir, "no-user-tags.meta"),
      JSON.stringify({
        headers: {
          "x-next-cache-tags":
            "_N_T_/layout,_N_T_/no-user-tags/page,_N_T_/no-user-tags",
        },
      }),
    );

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-no-user-tags",
          pathname: "/no-user-tags",
          parentOutputId: "app-page-no-user-tags",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "",
      tempDir,
    );

    expect(result.copiedCount).toBe(1);
    const destFile = path.join(outputDir, "no-user-tags.html");
    expect(fs.existsSync(destFile)).toBe(true);
  });

  it("respects basePath when copying prerendered pages", async () => {
    const htmlFile = path.join(tempDir, "about.html");
    await fsp.writeFile(htmlFile, "<html>About</html>");

    const outputs: AdapterOutputs = {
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
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "/docs",
      tempDir,
    );

    expect(result.copiedCount).toBe(1);
    const destFile = path.join(outputDir, "docs", "about.html");
    expect(fs.existsSync(destFile)).toBe(true);
  });

  it("materializes a basePath-carrying prerender pathname at a single-basePath disk path", async () => {
    // Real Next reports the pathname WITH basePath baked in (/docs/about). It
    // must land at static/docs/about.html — the exact path the manifest's
    // prerender rewrite targetUri (/docs/about.html) points at — NOT the
    // double-based static/docs/docs/about.html.
    const htmlFile = path.join(tempDir, "about.html");
    await fsp.writeFile(htmlFile, "<html>About</html>");

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-about",
          pathname: "/docs/about",
          parentOutputId: "app-page-about",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "/docs",
      tempDir,
    );

    expect(result.copiedCount).toBe(1);
    expect(fs.existsSync(path.join(outputDir, "docs", "about.html"))).toBe(
      true,
    );
    expect(
      fs.existsSync(path.join(outputDir, "docs", "docs", "about.html")),
    ).toBe(false);
  });

  it("skips an internal prerender (/docs/_not-found) under basePath", async () => {
    // The "/_" internal filter must see the stripped path; /docs/_not-found
    // would otherwise slip through and materialize a bogus asset.
    const htmlFile = path.join(tempDir, "nf.html");
    await fsp.writeFile(htmlFile, "<html>404</html>");

    const outputs: AdapterOutputs = {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [
        {
          type: "PRERENDER",
          id: "prerender-nf",
          pathname: "/docs/_not-found",
          parentOutputId: "x",
          groupId: 1,
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const result = await processStaticAssets(
      outputs,
      distDir,
      outputDir,
      "/docs",
      tempDir,
    );

    expect(result.copiedCount).toBe(0);
  });
});

describe("copyPublicAssets", () => {
  let tempDir: string;
  let projectDir: string;
  let outputDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "public-assets-"));
    projectDir = path.join(tempDir, "project");
    outputDir = path.join(tempDir, "output", "static");
    await fsp.mkdir(projectDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("copies public/ files (including nested) into the static directory", async () => {
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(path.join(publicDir, "icons"), { recursive: true });
    await fsp.writeFile(path.join(publicDir, "next.svg"), "<svg></svg>");
    await fsp.writeFile(path.join(publicDir, "icons", "logo.png"), "png-bytes");

    await copyPublicAssets(projectDir, outputDir, "");

    expect(fs.readFileSync(path.join(outputDir, "next.svg"), "utf-8")).toBe(
      "<svg></svg>",
    );
    expect(
      fs.readFileSync(path.join(outputDir, "icons", "logo.png"), "utf-8"),
    ).toBe("png-bytes");
  });

  it("is a no-op when the project has no public/ folder", async () => {
    await copyPublicAssets(projectDir, outputDir, "");

    expect(fs.existsSync(path.join(outputDir, "next.svg"))).toBe(false);
  });

  it("nests public assets under basePath", async () => {
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, "next.svg"), "<svg></svg>");

    await copyPublicAssets(projectDir, outputDir, "/docs");

    expect(fs.existsSync(path.join(outputDir, "docs", "next.svg"))).toBe(true);
  });

  it("fails loudly when a public file collides with a generated route directory", async () => {
    // public/docs is a FILE, but a generated /docs/* route already created a
    // static/docs/ DIRECTORY. The flat static tree cannot hold both, and
    // silently dropping either side would 404 in production, so this must throw
    // a specific error rather than the opaque ERR_FS_CP_NON_DIR_TO_DIR fs.cp
    // would produce.
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, "docs"), "public-file");

    await fsp.mkdir(path.join(outputDir, "docs"), { recursive: true });
    await fsp.writeFile(
      path.join(outputDir, "docs", "getting-started.html"),
      "<html>route</html>",
    );

    await expect(copyPublicAssets(projectDir, outputDir, "")).rejects.toThrow(
      /collides with generated route output/,
    );
  });

  it("fails loudly when a public directory collides with a generated route file", async () => {
    // public/docs is a DIRECTORY, but a generated /docs route already created a
    // static/docs FILE. Same unrepresentable conflict as above; must throw a
    // specific error rather than the opaque ERR_FS_CP_DIR_TO_NON_DIR.
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(path.join(publicDir, "docs"), { recursive: true });
    await fsp.writeFile(
      path.join(publicDir, "docs", "logo.png"),
      "public-nested",
    );

    await fsp.mkdir(outputDir, { recursive: true });
    await fsp.writeFile(path.join(outputDir, "docs"), "generated-route");

    await expect(copyPublicAssets(projectDir, outputDir, "")).rejects.toThrow(
      /collides with generated route output/,
    );
  });

  it("skips a public file shadowed by a same-named generated file", async () => {
    // A generated route file and a public file share a name — both are files,
    // so this is representable. Next routing shadows the public file with the
    // route, so the generated file wins and the copy continues.
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, "sitemap.xml"), "public-sitemap");
    await fsp.writeFile(path.join(publicDir, "logo.svg"), "<svg></svg>");

    await fsp.mkdir(outputDir, { recursive: true });
    await fsp.writeFile(
      path.join(outputDir, "sitemap.xml"),
      "generated-sitemap",
    );

    await copyPublicAssets(projectDir, outputDir, "");

    // The generated file wins...
    expect(fs.readFileSync(path.join(outputDir, "sitemap.xml"), "utf-8")).toBe(
      "generated-sitemap",
    );
    // ...and the non-colliding public file is still copied.
    expect(fs.readFileSync(path.join(outputDir, "logo.svg"), "utf-8")).toBe(
      "<svg></svg>",
    );
  });

  it("fails loudly when a public .html shadows a prerendered page (different URL, same path)", async () => {
    // A prerendered /about page is materialized at static/about.html and served
    // for the URL /about. A public/about.html file's URL is /about.html but it
    // also lands at static/about.html. The two serve different bytes at one disk
    // path, so silently skipping would make /about.html serve the page HTML.
    const htmlFile = path.join(projectDir, "about-page.html");
    await fsp.writeFile(htmlFile, "<html>Prerendered About page</html>");

    const outputs: AdapterOutputs = {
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
          config: { renderingMode: "STATIC" },
          fallback: {
            filePath: htmlFile,
            initialRevalidate: false,
            postponedState: undefined,
          },
        },
      ],
      staticFiles: [],
    };

    const { prerenderedHtmlPaths } = await processStaticAssets(
      outputs,
      path.join(projectDir, ".next"),
      outputDir,
      "",
      projectDir,
    );

    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.writeFile(
      path.join(publicDir, "about.html"),
      "<html>Standalone public file</html>",
    );

    await expect(
      copyPublicAssets(projectDir, outputDir, "", prerenderedHtmlPaths),
    ).rejects.toThrow(/collides with a prerendered page/);

    // The prerendered page content must be untouched by the failed copy.
    expect(fs.readFileSync(path.join(outputDir, "about.html"), "utf-8")).toBe(
      "<html>Prerendered About page</html>",
    );
  });

  it("skips a public file that shares a URL with a generated file, not flagged as a prerender shadow", async () => {
    // A same-name generated file that is NOT a prerendered page (e.g. a hashed
    // asset or a /robots.txt route) owns the same URL as the public file, so it
    // must still be skipped silently — the prerender guard must not over-trigger.
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, "robots.txt"), "public-robots");

    await fsp.mkdir(outputDir, { recursive: true });
    await fsp.writeFile(path.join(outputDir, "robots.txt"), "generated-robots");

    // Empty prerender set — this destination is not a prerendered page.
    await copyPublicAssets(projectDir, outputDir, "", new Set());

    expect(fs.readFileSync(path.join(outputDir, "robots.txt"), "utf-8")).toBe(
      "generated-robots",
    );
  });

  it("skips a public file whose URL is owned by a generated route (no disk collision)", async () => {
    // public/about serves /about, but a generated /about route matches before
    // the catch-all static rule, so static/about would be unreachable dead
    // bytes that still count toward size validation. It must not be copied.
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(path.join(publicDir, "api"), { recursive: true });
    await fsp.writeFile(path.join(publicDir, "about"), "x".repeat(4096));
    await fsp.writeFile(path.join(publicDir, "api", "health"), "ok");
    // A genuinely reachable asset that no route owns — must still be copied.
    await fsp.writeFile(path.join(publicDir, "logo.svg"), "<svg></svg>");

    const routeOwnedUrlPaths = new Set(["/about", "/api/health"]);
    await copyPublicAssets(
      projectDir,
      outputDir,
      "",
      new Set(),
      routeOwnedUrlPaths,
    );

    expect(fs.existsSync(path.join(outputDir, "about"))).toBe(false);
    expect(fs.existsSync(path.join(outputDir, "api", "health"))).toBe(false);
    // The non-shadowed asset is copied.
    expect(fs.readFileSync(path.join(outputDir, "logo.svg"), "utf-8")).toBe(
      "<svg></svg>",
    );
  });

  it("skips a URL-shadowed public file under basePath (owned set is basePath-relative)", async () => {
    // Under basePath, public files land at static/<basePath>/... and the owned
    // set is basePath-relative (/about, not /docs/about). The shadow check keys
    // both sides basePath-relative, so a public/about shadowed by the /docs/about
    // route is still skipped, while a non-shadowed asset is still copied there.
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, "about"), "x".repeat(2048));
    await fsp.writeFile(path.join(publicDir, "logo.svg"), "<svg></svg>");

    await copyPublicAssets(
      projectDir,
      outputDir,
      "/docs",
      new Set(),
      new Set(["/about"]),
    );

    expect(fs.existsSync(path.join(outputDir, "docs", "about"))).toBe(false);
    expect(
      fs.readFileSync(path.join(outputDir, "docs", "logo.svg"), "utf-8"),
    ).toBe("<svg></svg>");
  });

  it("copies a public file whose URL is NOT route-owned (no over-skipping)", async () => {
    // The owned set lists /about, but this file's URL is /about-us — a distinct
    // URL. It must be copied; the skip must match the full URL, not a prefix.
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.writeFile(path.join(publicDir, "about-us.html"), "<html/>");

    await copyPublicAssets(
      projectDir,
      outputDir,
      "",
      new Set(),
      new Set(["/about"]),
    );

    expect(fs.existsSync(path.join(outputDir, "about-us.html"))).toBe(true);
  });

  it("does not overwrite existing _next/static assets", async () => {
    const publicDir = path.join(projectDir, "public");
    await fsp.mkdir(path.join(publicDir, "_next", "static"), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(publicDir, "_next", "static", "chunk.js"),
      "public-copy",
    );

    await fsp.mkdir(path.join(outputDir, "_next", "static"), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(outputDir, "_next", "static", "chunk.js"),
      "hashed-build-asset",
    );

    await copyPublicAssets(projectDir, outputDir, "");

    expect(
      fs.readFileSync(
        path.join(outputDir, "_next", "static", "chunk.js"),
        "utf-8",
      ),
    ).toBe("hashed-build-asset");
  });
});
