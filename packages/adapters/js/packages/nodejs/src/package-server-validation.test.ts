import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const VALIDATION_MESSAGE = "Generated hosting manifest is invalid: forced";

// The orchestrator only ever assembles a valid manifest, so the validation
// failure path is unreachable through public inputs. Forcing this one function
// to throw is the narrowest seam that proves the artifact stays unpublished.
vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: () => {
    throw new Error(VALIDATION_MESSAGE);
  },
}));

const { packageServer } = await import("./index.js");

const PACKAGE_TIMEOUT_MS = 60_000;

let projectRoot: string;
let outputDir: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "amplify-pkg-invalid-"));
  outputDir = join(projectRoot, ".amplify");
  writeFileSync(
    join(projectRoot, "package.json"),
    JSON.stringify({ name: "qa", main: "server.js", type: "module" }),
    "utf8",
  );
  writeFileSync(join(projectRoot, "server.js"), "export default {};\n", "utf8");
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("packageServer / manifest validation failure", () => {
  it(
    "publishes no artifact when the manifest fails validation",
    async () => {
      await expect(packageServer({ projectRoot, outputDir })).rejects.toThrow(
        VALIDATION_MESSAGE,
      );

      expect(existsSync(outputDir)).toBe(false);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "removes the staging directory when validation fails",
    async () => {
      await expect(packageServer({ projectRoot, outputDir })).rejects.toThrow(
        VALIDATION_MESSAGE,
      );

      expect(readdirSync(dirname(outputDir)).sort()).toEqual([
        "package.json",
        "server.js",
      ]);
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "does not leave a previous artifact behind when validation fails",
    async () => {
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(
        join(outputDir, "deployment-manifest.json"),
        JSON.stringify({
          version: 1,
          routes: [],
          compute: {},
          staticAssets: "",
        }),
        "utf8",
      );

      await expect(packageServer({ projectRoot, outputDir })).rejects.toThrow(
        VALIDATION_MESSAGE,
      );

      expect(existsSync(join(outputDir, "deployment-manifest.json"))).toBe(
        false,
      );
    },
    PACKAGE_TIMEOUT_MS,
  );
});
