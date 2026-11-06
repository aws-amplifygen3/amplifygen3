import { describe, it, expect, afterEach } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PASSTHROUGH_MIDDLEWARE_SOURCE,
  stripServerMiddleware,
} from "../src/adapter/compute_generator";

/**
 * In edge mode Astro reports the middleware module through `astro:build:ssr` but keeps
 * it wired into the server manifest, so the render compute ran the app's middleware a
 * second time on every request. These tests pin the stub that prevents that.
 *
 * The layout mirrors a real Astro 6/7 build: the manifest chunk imports
 * `../virtual_astro_middleware.mjs`, and that file is the middlewareEntryPoint.
 */

const MIDDLEWARE_FILE = "virtual_astro_middleware.mjs";

/** The app's middleware as Astro emits it, with an observable side effect. */
const APP_MIDDLEWARE_SOURCE = [
  "export const onRequest = async (_context, next) => {",
  "  globalThis.__appMiddlewareRuns = (globalThis.__appMiddlewareRuns ?? 0) + 1;",
  "  const response = await next();",
  '  response.headers.set("x-mw-header", "applied");',
  "  return response;",
  "};",
  "",
].join("\n");

const createdDirs: string[] = [];

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__appMiddlewareRuns;
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A dist/server with the middleware module, and a render compute copied from it. */
function scaffold(): {
  serverDistDir: string;
  computeDir: string;
  middlewareEntry: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astro-strip-mw-"));
  createdDirs.push(root);

  const serverDistDir = path.join(root, "dist", "server");
  const computeDir = path.join(root, ".amplify", "compute", "default");
  const manifestChunk = [
    "export const manifest = {",
    `  middleware: () => import("../${MIDDLEWARE_FILE}"),`,
    "};",
    "",
  ].join("\n");

  for (const serverDir of [serverDistDir, path.join(computeDir, "server")]) {
    fs.mkdirSync(path.join(serverDir, "chunks"), { recursive: true });
    fs.writeFileSync(
      path.join(serverDir, MIDDLEWARE_FILE),
      APP_MIDDLEWARE_SOURCE,
    );
    fs.writeFileSync(
      path.join(serverDir, "chunks", "server.mjs"),
      manifestChunk,
    );
  }

  return {
    serverDistDir,
    computeDir,
    middlewareEntry: path.join(serverDistDir, MIDDLEWARE_FILE),
  };
}

describe("stripServerMiddleware", () => {
  it("replaces the render compute's middleware module with a pass-through", async () => {
    const { serverDistDir, computeDir, middlewareEntry } = scaffold();

    const target = await stripServerMiddleware(
      middlewareEntry,
      serverDistDir,
      computeDir,
    );

    expect(target).toBe(path.join(computeDir, "server", MIDDLEWARE_FILE));
    expect(fs.readFileSync(target, "utf-8")).toBe(
      PASSTHROUGH_MIDDLEWARE_SOURCE,
    );
  });

  it("leaves dist/ untouched, so the middleware compute still bundles the real module", async () => {
    const { serverDistDir, computeDir, middlewareEntry } = scaffold();

    await stripServerMiddleware(middlewareEntry, serverDistDir, computeDir);

    expect(fs.readFileSync(middlewareEntry, "utf-8")).toBe(
      APP_MIDDLEWARE_SOURCE,
    );
  });

  it("stops the render from running the app's middleware through its manifest", async () => {
    const { serverDistDir, computeDir, middlewareEntry } = scaffold();

    await stripServerMiddleware(middlewareEntry, serverDistDir, computeDir);

    // Load it the way the render does: through the manifest's dynamic import.
    const { manifest } = await import(
      pathToFileURL(path.join(computeDir, "server", "chunks", "server.mjs"))
        .href
    );
    const { onRequest } = await manifest.middleware();
    const rendered = new Response("page");
    const response = await onRequest({}, async () => rendered);

    expect(response).toBe(rendered);
    expect(response.headers.get("x-mw-header")).toBeNull();
    expect(
      (globalThis as Record<string, unknown>).__appMiddlewareRuns,
    ).toBeUndefined();
  });

  it("keeps a middleware module in a subdirectory at the same relative path", async () => {
    const { serverDistDir, computeDir } = scaffold();
    const nested = path.join(serverDistDir, "chunks", "middleware_Ab12.mjs");
    fs.writeFileSync(nested, APP_MIDDLEWARE_SOURCE);

    const target = await stripServerMiddleware(
      nested,
      serverDistDir,
      computeDir,
    );

    expect(target).toBe(
      path.join(computeDir, "server", "chunks", "middleware_Ab12.mjs"),
    );
    expect(fs.readFileSync(target, "utf-8")).toBe(
      PASSTHROUGH_MIDDLEWARE_SOURCE,
    );
  });

  it("writes the stub even when the copy step skipped the module", async () => {
    // The manifest still imports it, so a missing file would crash the render; a
    // stub there is both loadable and inert.
    const { serverDistDir, computeDir, middlewareEntry } = scaffold();
    fs.rmSync(path.join(computeDir, "server", MIDDLEWARE_FILE));

    const target = await stripServerMiddleware(
      middlewareEntry,
      serverDistDir,
      computeDir,
    );

    expect(fs.readFileSync(target, "utf-8")).toBe(
      PASSTHROUGH_MIDDLEWARE_SOURCE,
    );
  });

  it("fails the build when the middleware module is outside dist/server", async () => {
    const { serverDistDir, computeDir } = scaffold();
    const outside = path.join(path.dirname(serverDistDir), "middleware.mjs");

    await expect(
      stripServerMiddleware(outside, serverDistDir, computeDir),
    ).rejects.toThrow(/outside .*Refusing to deploy/s);
  });

  it("fails the build when handed dist/server itself", async () => {
    const { serverDistDir, computeDir } = scaffold();

    await expect(
      stripServerMiddleware(serverDistDir, serverDistDir, computeDir),
    ).rejects.toThrow(/Refusing to deploy/);
  });
});
