import { describe, it, expect, vi, afterEach } from "vitest";
import { loadServerEntry } from "../src/loader.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loadServerEntry", () => {
  /**
   * Requirements: 13.1 — CJS loading via createRequire
   */
  it("loads a CJS module using createRequire", async () => {
    // node:path is a built-in CJS-compatible module that always resolves
    await expect(loadServerEntry("node:path", "cjs")).resolves.toBeUndefined();
  });

  /**
   * Requirements: 13.2 — ESM loading via dynamic import
   */
  it("loads an ESM module using dynamic import", async () => {
    // node:path is also importable via ESM
    await expect(loadServerEntry("node:path", "esm")).resolves.toBeUndefined();
  });

  /**
   * Requirements: 13.4 — Descriptive error on load failure
   */
  it("throws a descriptive error when CJS module cannot be found", async () => {
    await expect(
      loadServerEntry("./nonexistent-module-abc123.js", "cjs"),
    ).rejects.toThrow(/Failed to load server entry.*nonexistent-module-abc123/);
  });

  it("throws a descriptive error when ESM module cannot be found", async () => {
    await expect(
      loadServerEntry("./nonexistent-module-abc123.js", "esm"),
    ).rejects.toThrow(/Failed to load server entry.*nonexistent-module-abc123/);
  });

  it("includes module system in the error message", async () => {
    await expect(loadServerEntry("./no-such-file.js", "cjs")).rejects.toThrow(
      /\(cjs\)/,
    );

    await expect(loadServerEntry("./no-such-file.js", "esm")).rejects.toThrow(
      /\(esm\)/,
    );
  });
});
