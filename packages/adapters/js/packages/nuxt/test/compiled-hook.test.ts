import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fsp from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// Everything except the size validators is stubbed: this file is about the
// wiring in `handleCompiled`, not about what the collaborators compute. The
// size validators are spied (not stubbed away) because proving they are called
// — and called before the manifest is written — is the whole point.
//
// Same technique as nextjs/test/adapter.test.ts, which spies its size validator
// to prove the closure assertion runs before Stage 4.
vi.mock("../src/size-validator.js", () => ({
  validateComputeBundleSize: vi.fn(),
  validateStaticAssetSizes: vi.fn(),
}));

vi.mock("../src/nitro-build-info-extractor.js", () => ({
  NitroBuildInfoExtractor: vi.fn().mockImplementation(function () {
    return {
      extract: vi.fn().mockResolvedValue({ hasSSR: true }),
    };
  }),
}));

vi.mock("../src/manifest-generator.js", () => ({
  ManifestGenerator: vi.fn().mockImplementation(function () {
    return {
      generate: vi
        .fn()
        .mockReturnValue({ version: 1, routes: [], compute: {} }),
    };
  }),
}));

vi.mock("../src/filepath-validator.js", () => ({
  validateFilepaths: vi.fn().mockReturnValue([]),
  assertValidFilepaths: vi.fn(),
}));

vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: vi.fn(),
}));

import { handleCompiled } from "../src/compiled-hook.js";
import {
  validateComputeBundleSize,
  validateStaticAssetSizes,
} from "../src/size-validator.js";
import { ManifestGenerator } from "../src/manifest-generator.js";

let amplifyDir: string;
let serverDir: string;
let publicDir: string;

function makeNitro(): any {
  return {
    options: {
      output: { dir: amplifyDir, serverDir, publicDir },
    },
  };
}

function manifestPath(): string {
  return path.join(amplifyDir, "deployment-manifest.json");
}

beforeEach(async () => {
  vi.clearAllMocks();
  // `clearAllMocks` clears call history but NOT implementations, so a test that
  // makes a validator throw would leak that throw into every test after it.
  // These two are plain `vi.fn()`s, so a reset restores the passing behaviour
  // (return undefined) — unlike the class mocks above, whose implementations
  // must survive.
  vi.mocked(validateStaticAssetSizes).mockReset();
  vi.mocked(validateComputeBundleSize).mockReset();

  amplifyDir = await fsp.mkdtemp(path.join(os.tmpdir(), "nuxt-compiled-hook-"));
  serverDir = path.join(amplifyDir, "compute", "default");
  publicDir = path.join(amplifyDir, "static");
  await fsp.mkdir(serverDir, { recursive: true });
  await fsp.mkdir(publicDir, { recursive: true });
});

afterEach(async () => {
  await fsp.rm(amplifyDir, { recursive: true, force: true });
});

describe("handleCompiled — size validation wiring", () => {
  // Without this, removing either call from compiled-hook.ts would leave all 16
  // size-validator unit tests passing and the adapter silently unprotected.
  it("validates both the static output and the compute bundle", async () => {
    await handleCompiled(makeNitro());

    expect(validateStaticAssetSizes).toHaveBeenCalledTimes(1);
    expect(validateComputeBundleSize).toHaveBeenCalledTimes(1);
  });

  // The two directories are easy to transpose, and transposing them would be
  // near-invisible: each validator would still run, just against the wrong tree,
  // and would pass on almost any real build.
  it("passes the static dir to the asset check and the server dir to the bundle check", async () => {
    await handleCompiled(makeNitro());

    expect(validateStaticAssetSizes).toHaveBeenCalledWith(publicDir);
    expect(validateComputeBundleSize).toHaveBeenCalledWith(serverDir);
  });
});

describe("handleCompiled — validation runs before the manifest is written", () => {
  it("writes the manifest when both checks pass", async () => {
    await handleCompiled(makeNitro());

    expect(fs.existsSync(manifestPath())).toBe(true);
  });

  it("does not write a manifest when the static check fails", async () => {
    vi.mocked(validateStaticAssetSizes).mockImplementation(() => {
      throw new Error("[nuxt] Static asset size validation failed: too big");
    });

    await expect(handleCompiled(makeNitro())).rejects.toThrow(
      /Static asset size validation failed/,
    );
    expect(fs.existsSync(manifestPath())).toBe(false);
  });

  it("does not write a manifest when the compute check fails", async () => {
    vi.mocked(validateComputeBundleSize).mockImplementation(() => {
      throw new Error("[nuxt] Compute bundle size validation failed: too big");
    });

    await expect(handleCompiled(makeNitro())).rejects.toThrow(
      /Compute bundle size validation failed/,
    );
    expect(fs.existsSync(manifestPath())).toBe(false);
  });

  // Ordering, stated as behaviour rather than as a call sequence: an undeployable
  // build should fail on the size, not spend work generating a manifest that can
  // never be used.
  it("does not even generate a manifest when a size check fails", async () => {
    vi.mocked(validateComputeBundleSize).mockImplementation(() => {
      throw new Error("[nuxt] Compute bundle size validation failed: too big");
    });

    await expect(handleCompiled(makeNitro())).rejects.toThrow();
    expect(ManifestGenerator).not.toHaveBeenCalled();
  });
});
