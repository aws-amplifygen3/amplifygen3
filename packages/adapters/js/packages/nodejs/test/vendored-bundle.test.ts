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

const EXPECTED_PACKAGES = [
  "@mapbox/node-pre-gyp",
  "@aws-amplifygen3/deployment-manifest",
  "@aws-amplifygen3/nodejs-server-runtime",
  "@vercel/nft",
  "fs-extra",
  "jsonc-parser",
];

describe("vendored bundle", () => {
  it("contains the expected packages and only published files", () => {
    const problems = assertVendoredBundle(bundleNodeModules, EXPECTED_PACKAGES);
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
