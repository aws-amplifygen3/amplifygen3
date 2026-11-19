import * as path from "path";
import fs from "fs-extra";
import type { Builder } from "@sveltejs/kit";
import { runAdaptPipeline } from "./adapter/adapt_pipeline.js";

const SVELTEKIT_OUTPUT_DIR = ".svelte-kit/output";
const SERVER_DIR = "server";
const CLIENT_DIR = "client";
const PRERENDERED_DIR = "prerendered";

function createFilesystemBuilder(appRoot: string) {
  const outputBase = path.join(appRoot, SVELTEKIT_OUTPUT_DIR);
  const serverDir = path.join(outputBase, SERVER_DIR);
  const clientDir = path.join(outputBase, CLIENT_DIR);
  const prerenderedDir = path.join(outputBase, PRERENDERED_DIR);

  // Route → HTML file, relative to prerendered/pages/, recorded while walking
  // so the on-disk layout (`about.html` or `about/index.html` under
  // `trailingSlash: "always"`) is never re-derived from the normalised route.
  const pagesDir = path.join(prerenderedDir, "pages");
  const prerenderedFiles = new Map<string, string>();
  if (fs.existsSync(pagesDir)) {
    collectPrerenderedPages(pagesDir, pagesDir, prerenderedFiles);
  }
  const prerenderedPaths = new Set(prerenderedFiles.keys());

  // Without SvelteKit's Builder we cannot tell a page from a redirect stub by
  // path alone, so classify by content. Non-HTML files under pages/ are
  // prerendered endpoints (sitemap.xml, feeds): `prerendered.assets`.
  const prerenderedPages = new Map<string, { file: string }>();
  const prerenderedRedirects = new Map<
    string,
    { status: number; location: string }
  >();
  const prerenderedAssets = new Map<string, { type: string }>();
  for (const [p, file] of prerenderedFiles) {
    if (!file.endsWith(".html")) {
      prerenderedAssets.set(p, { type: "application/octet-stream" });
      continue;
    }
    const html = fs.readFileSync(path.join(pagesDir, file), "utf8");
    const stub = redirectStubTarget(html);
    if (stub) {
      prerenderedRedirects.set(p, { status: 307, location: stub });
      continue;
    }
    prerenderedPages.set(p, { file });
  }

  // The surface runAdaptPipeline uses, shaped like SvelteKit's Builder: the
  // write* methods return the relative paths they wrote (writeClient feeds the
  // public-asset routes; writePrerendered feeds the redirect-stub removal).
  return {
    // SvelteKit 3's shape: the kit configuration is the config object.
    config: {
      appDir: "_app",
      paths: { base: "" },
      files: { assets: path.join(appRoot, "static") },
    },
    log: { minor: (msg: string) => console.log(`[sveltekit] ${msg}`) },
    getBuildDirectory: (name: string) => path.join(outputBase, name),
    rimraf: (p: string) => fs.removeSync(p),
    mkdirp: (p: string) => fs.ensureDirSync(p),
    writeClient(dest: string): string[] {
      if (!fs.existsSync(clientDir)) return [];
      fs.copySync(clientDir, dest);
      return listFiles(clientDir);
    },
    writePrerendered(dest: string): string[] {
      // Like SvelteKit: pages/, dependencies/ and data/ are flattened into dest.
      const written: string[] = [];
      for (const sub of ["pages", "dependencies", "data"]) {
        const src = path.join(prerenderedDir, sub);
        if (!fs.existsSync(src)) continue;
        fs.copySync(src, dest);
        written.push(...listFiles(src));
      }
      return written;
    },
    writeServer(dest: string): string[] {
      fs.copySync(serverDir, dest);
      return listFiles(serverDir);
    },
    prerendered: {
      paths: prerenderedPaths,
      pages: prerenderedPages,
      redirects: prerenderedRedirects,
      assets: prerenderedAssets,
    },
  };
}

/** Every file under `dir`, as `/`-separated paths relative to `dir`. */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join("/"));
    }
  };
  walk(dir);
  return out;
}

/**
 * SvelteKit writes a redirect the crawler hit as this exact, complete document
 * (kit/src/core/postbuild/prerender.js):
 *
 *   <script>location.href="…";</script><meta http-equiv="refresh" content="0;url=…">
 *
 * Match the whole file against that shape rather than looking for a meta
 * refresh anywhere: a real page may legitimately use one (an auto-refreshing
 * dashboard) and must not be dropped. If SvelteKit changes the stub, this
 * reverts to treating it as a page — the safe direction.
 */
export function redirectStubTarget(html: string): string | null {
  const m =
    /^\s*<script>location\.href=.*?;<\/script><meta http-equiv="refresh" content="0;url=([^"]*)">\s*$/s.exec(
      html,
    );
  return m ? m[1] : null;
}

export function isRedirectStub(html: string): boolean {
  return redirectStubTarget(html) !== null;
}

function collectPrerenderedPages(
  baseDir: string,
  currentDir: string,
  out: Map<string, string>,
): void {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectPrerenderedPages(baseDir, fullPath, out);
      continue;
    }
    const file = path.relative(baseDir, fullPath).split(path.sep).join("/");
    let routePath = "/" + file;
    if (file.endsWith(".html")) {
      routePath = routePath
        .replace(/\/index\.html$/, "/")
        .replace(/\.html$/, "");
      if (routePath !== "/") routePath = routePath.replace(/\/$/, "");
    }
    out.set(routePath, file);
  }
}

export async function build(appRoot: string): Promise<void> {
  if (!fs.existsSync(appRoot)) {
    throw new Error(`[sveltekit] appRoot does not exist: ${appRoot}`);
  }

  const serverOutputDir = path.join(appRoot, SVELTEKIT_OUTPUT_DIR, SERVER_DIR);
  if (!fs.existsSync(serverOutputDir)) {
    throw new Error(
      `[sveltekit] SvelteKit build output not found at ${serverOutputDir}. Run "svelte-kit build" first.`,
    );
  }

  const outputDir = path.join(appRoot, ".amplify");

  const builder = createFilesystemBuilder(appRoot);
  await runAdaptPipeline({
    builder: builder as unknown as Builder,
    outputDir,
    computeName: "default",
  });
}
