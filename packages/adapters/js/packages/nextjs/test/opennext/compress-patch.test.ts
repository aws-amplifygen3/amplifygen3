import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Only the logger is mocked so importing compute_generator stays quiet.
// node:fs is kept REAL: these tests exercise disableResponseCompression
// against a real server.js in a temp directory.
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  disableResponseCompression,
  injectIsrCacheHandler,
} from "../../src/opennext/adapter/compute_generator.js";

const ANCHOR =
  "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)";

// Realistic Next standalone server.js shape: the inlined config literal
// (where the customer's `compress: true` default lives) and the anchor line
// the patch keys off.
const ORIGINAL_SERVER = [
  'const nextConfig = { basePath: "", compress: true };',
  ANCHOR,
  'const serverOptions = { dir: ".", port: 3000 };',
  "startServer(serverOptions).catch((err) => {",
  "  console.error(err);",
  "  process.exit(1);",
  "})",
].join("\n");

describe("disableResponseCompression", () => {
  let tmpDir: string;
  let serverJsPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "compress-patch-"));
    serverJsPath = path.join(tmpDir, "server.js");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inserts compress = false before the inlined config assignment", () => {
    fs.writeFileSync(serverJsPath, ORIGINAL_SERVER);

    disableResponseCompression(tmpDir, "15.0.0");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    expect(out).toContain("nextConfig.compress = false;");
    expect(out).toContain(ANCHOR);
    // The override must execute before the config is serialized to the env.
    expect(out.indexOf("nextConfig.compress = false;")).toBeLessThan(
      out.indexOf(ANCHOR),
    );
    // The original trailing startServer call is untouched.
    expect(out).toContain("startServer(serverOptions)");
  });

  it("overrides a customer-set compress value (inlined literal is not consulted)", () => {
    fs.writeFileSync(serverJsPath, ORIGINAL_SERVER);

    disableResponseCompression(tmpDir, "15.0.0");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    // The literal still carries the customer's value; the assignment after it
    // wins because it runs before JSON.stringify snapshots the config.
    expect(out).toContain("compress: true");
    expect(out).toContain("nextConfig.compress = false;");
  });

  it("is idempotent: a second run does not duplicate the override", () => {
    fs.writeFileSync(serverJsPath, ORIGINAL_SERVER);

    disableResponseCompression(tmpDir, "15.0.0");
    disableResponseCompression(tmpDir, "15.0.0");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    const occurrences = out.split("nextConfig.compress = false;").length - 1;
    expect(occurrences).toBe(1);
  });

  it("no-ops for Next >= 16.2 (native adapter path forces compress: false at build)", () => {
    // No server.js on disk: the version guard must return before any fs access.
    expect(() => disableResponseCompression(tmpDir, "16.2.0")).not.toThrow();
  });

  it("throws when standalone server.js is missing", () => {
    expect(() => disableResponseCompression(tmpDir, "15.0.0")).toThrow(
      /standalone server\.js not found/,
    );
  });

  it("throws when the inlined config anchor is missing", () => {
    fs.writeFileSync(serverJsPath, "startServer({})");

    expect(() => disableResponseCompression(tmpDir, "15.0.0")).toThrow(
      /could not locate the inlined/,
    );
  });

  // Composition guard: disableResponseCompression and the ISR flow's
  // patchStandaloneServerConfig both mid-file-replace at the SAME
  // __NEXT_PRIVATE_STANDALONE_CONFIG anchor (plus the ISR flow's EOF appends).
  // Run in adapter order (compress first, then injectIsrCacheHandler) both
  // overrides must land before the assignment and neither may clobber the other.
  it("composes with injectIsrCacheHandler: compress and cacheHandler overrides both precede the anchor", () => {
    fs.writeFileSync(serverJsPath, ORIGINAL_SERVER);

    disableResponseCompression(tmpDir, "15.0.0");
    // appBuildOutputPath has no .next, so hasCustomerCacheHandler is false and
    // "15.0.0" is below the >= 16.2 early return: the full inject path runs.
    injectIsrCacheHandler(tmpDir, path.join(tmpDir, "app-build"), "15.0.0");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    expect(out).toContain("nextConfig.compress = false;");
    expect(out).toContain("nextConfig.cacheHandler");
    expect(out).toContain("nextConfig.cacheMaxMemorySize = 0");
    expect(out).toContain(ANCHOR);

    const anchorIdx = out.indexOf(ANCHOR);
    expect(out.indexOf("nextConfig.compress = false;")).toBeLessThan(anchorIdx);
    expect(out.indexOf("nextConfig.cacheHandler")).toBeLessThan(anchorIdx);
  });
});
