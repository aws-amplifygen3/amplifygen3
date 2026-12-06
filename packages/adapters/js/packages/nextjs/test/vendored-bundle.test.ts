import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertVendoredBundle } from "@aws-amplifygen3/bundle-tools";
import { describe, expect, it } from "vitest";

/**
 * The vendored `node_modules` that `npm run build` writes for this adapter.
 * The checks live in `@aws-amplifygen3/bundle-tools` beside the filter they verify; this
 * file only names what this adapter vendors.
 */
const bundleNodeModules = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "dist",
  "bundle",
  "node_modules",
);

// The list the bundle script vendors from (see package.json and
// published-dependencies.test.ts), so this check cannot drift from it.
const EXPECTED_PACKAGES: string[] =
  JSON.parse(
    fs.readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "package.json",
      ),
      "utf8",
    ),
  ).amplifyVendoredDependencies ?? [];

describe("vendored bundle", () => {
  it("vendors a declared list of packages", () => {
    expect(EXPECTED_PACKAGES.length).toBeGreaterThan(0);
  });

  it("contains the expected packages and only published files", () => {
    const problems = assertVendoredBundle(bundleNodeModules, EXPECTED_PACKAGES);
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
