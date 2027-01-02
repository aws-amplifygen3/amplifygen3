import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPlatformBinaryPackage } from "@aws-amplifygen3/bundle-tools";
import { describe, expect, it } from "vitest";

/**
 * The bundle vendors its runtime dependencies into dist/bundle/node_modules.
 * A package that is vendored AND listed in `dependencies` is installed twice:
 * once inside the bundle and again at the consumer's top level, where npm also
 * auto-installs that copy's required peers. For @opennextjs/aws that peer is
 * `next`, so `npx @aws-amplifygen3/adapter-nextjs` in a fresh directory used to
 * install a second Next.js (with its native SWC binary) that the bundle never
 * loads. `dependencies` therefore lists only what the bundle cannot vendor:
 * packages with platform-specific native binaries.
 */
const manifest = JSON.parse(
  fs.readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    ),
    "utf8",
  ),
) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  amplifyVendoredDependencies?: string[];
};

const vendored = manifest.amplifyVendoredDependencies ?? [];
const dependencies = Object.keys(manifest.dependencies ?? {});

describe("published dependencies", () => {
  it("names the packages the bundle vendors", () => {
    expect(vendored).toEqual(
      expect.arrayContaining([
        "@opennextjs/aws",
        "@aws-amplifygen3/deployment-manifest",
        "@aws-amplifygen3/nodejs-server-runtime",
        "@vercel/nft",
      ]),
    );
  });

  it("declares every vendored package as a devDependency, so the build can copy it", () => {
    const missing = vendored.filter((n) => !manifest.devDependencies?.[n]);
    expect(missing).toEqual([]);
  });

  it("does not also list a vendored package in dependencies", () => {
    expect(dependencies.filter((n) => vendored.includes(n))).toEqual([]);
  });

  it("lists only platform-binary packages in dependencies", () => {
    expect(dependencies.filter((n) => !isPlatformBinaryPackage(n))).toEqual([]);
  });

  // `npx` installs the newest version a range allows, so a range lets an
  // upstream release change what every build runs.
  it("pins every dependency to an exact version", () => {
    const ranges = Object.entries(manifest.dependencies ?? {}).filter(
      ([, version]) => !/^\d+\.\d+\.\d+$/.test(version),
    );
    expect(ranges).toEqual([]);
  });
});
