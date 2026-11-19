import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { stripTrailingSlashRedirectsFromCompute } from "../src/trailing-slash-redirects.js";

// Redirects Next writes to routes-manifest.json (next/dist/lib/load-custom-routes),
// verbatim from real builds. For `trailingSlash: true`:
const NEXT_ADD_SLASH = {
  source: "/:notfile((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/\\.]+)",
  destination: "/:notfile/",
  internal: true,
  statusCode: 308,
  regex: "^(?:/((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/\\.]+))$",
};
const NEXT_FILE_NO_SLASH = {
  source: "/:file((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/]+\\.\\w+)/",
  destination: "/:file",
  internal: true,
  missing: [{ type: "header", key: "x-nextjs-data" }],
  statusCode: 308,
  regex: "^(?:/((?!\\.well-known(?:/.*)?)(?:[^/]+/)*[^/]+\\.\\w+))/$",
};
// ...plus this one when `basePath` is set ("/docs" here).
const NEXT_BASEPATH_ADD_SLASH = {
  source: "/docs",
  destination: "/docs/",
  basePath: false,
  internal: true,
  statusCode: 308,
  regex: "^/docs$",
};
// For `trailingSlash: false`, Next writes the opposite redirect instead.
const NEXT_STRIP_SLASH = {
  source: "/:path+/",
  destination: "/:path+",
  internal: true,
  statusCode: 308,
  regex: "^(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))/$",
};
const CUSTOMER_REDIRECT = {
  source: "/old/",
  destination: "/new/",
  statusCode: 308,
  regex: "^/old(?:/)?$",
};

describe("stripTrailingSlashRedirectsFromCompute", () => {
  let dir: string;
  const routesPath = () => path.join(dir, ".next", "routes-manifest.json");

  async function writeCompute(trailingSlash: boolean, redirects: object[]) {
    await fsp.writeFile(
      path.join(dir, ".next", "required-server-files.json"),
      JSON.stringify({ version: 1, config: { trailingSlash } }),
    );
    await fsp.writeFile(
      routesPath(),
      JSON.stringify({ version: 3, basePath: "", redirects, rewrites: [] }),
    );
  }

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "strip-slash-"));
    await fsp.mkdir(path.join(dir, ".next"));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("removes Next's trailing-slash redirects and keeps the customer's", async () => {
    await writeCompute(true, [
      NEXT_BASEPATH_ADD_SLASH,
      NEXT_FILE_NO_SLASH,
      NEXT_ADD_SLASH,
      CUSTOMER_REDIRECT,
    ]);

    await stripTrailingSlashRedirectsFromCompute(dir);

    const after = JSON.parse(await fsp.readFile(routesPath(), "utf-8"));
    expect(after.redirects).toEqual([CUSTOMER_REDIRECT]);
    expect(after).toMatchObject({ version: 3, basePath: "", rewrites: [] });
  });

  it("leaves an app without trailingSlash untouched", async () => {
    await writeCompute(false, [NEXT_STRIP_SLASH]);
    const before = await fsp.readFile(routesPath(), "utf-8");

    await stripTrailingSlashRedirectsFromCompute(dir);

    expect(await fsp.readFile(routesPath(), "utf-8")).toBe(before);
  });

  it("leaves the manifest untouched when Next wrote no trailing-slash redirects", async () => {
    // e.g. the customer set skipTrailingSlashRedirect themselves
    await writeCompute(true, [CUSTOMER_REDIRECT]);
    const before = await fsp.readFile(routesPath(), "utf-8");

    await stripTrailingSlashRedirectsFromCompute(dir);

    expect(await fsp.readFile(routesPath(), "utf-8")).toBe(before);
  });

  it("does nothing for a compute without Next manifests", async () => {
    await expect(
      stripTrailingSlashRedirectsFromCompute(dir),
    ).resolves.toBeUndefined();
  });
});
