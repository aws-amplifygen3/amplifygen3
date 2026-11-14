import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  isCiBuild,
  packRegistryTarballs,
  publishableInOrder,
  tarballSlug,
} from "../pack-registry-tarballs.mjs";

/**
 * The registry tarballs are what every registry receives — the internal test
 * registry now, npmjs.org at GA — and their manifest is how a publisher proves
 * it ships the tested bytes. These checks hold the contract without packing:
 * `npm test` packs for real in `posttest`.
 */
describe("pack-registry-tarballs", () => {
  const root = JSON.parse(readFileSync("package.json", "utf8")) as {
    workspaces: string[];
  };
  const publishable = publishableInOrder();
  const names = publishable.map(({ manifest }) => manifest.name as string);

  it("packs every non-private workspace and nothing else", () => {
    const expected = root.workspaces
      .map(
        (dir) =>
          JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
            name: string;
            private?: boolean;
          },
      )
      .filter((m) => m.private !== true)
      .map((m) => m.name)
      .sort();
    expect([...names].sort()).toEqual(expected);
    expect(names).not.toContain("@aws-amplifygen3/bundle-tools");
  });

  it("lists a package after every workspace package it depends on", () => {
    for (const [index, { manifest }] of publishable.entries()) {
      const deps = Object.keys(
        (manifest as { dependencies?: Record<string, string> }).dependencies ??
          {},
      ).filter((d) => names.includes(d));
      for (const dep of deps) {
        expect(
          names.indexOf(dep),
          `${manifest.name} depends on ${dep}, which must be listed first`,
        ).toBeLessThan(index);
      }
    }
  });

  it("packs from posttest only under CI, so a local test loop pays nothing", () => {
    expect(isCiBuild({})).toBe(false);
    expect(isCiBuild({ CI: "true" })).toBe(true); // hosted CI
    expect(isCiBuild({ BRAZIL_PACKAGE_NAME: "x" })).toBe(true); // the release build sets its marker, not CI
  });

  it("names tarballs the way npm pack does", () => {
    expect(tarballSlug("@aws-amplifygen3/adapter-nextjs")).toBe(
      "aws-amplifygen3-adapter-nextjs",
    );
    expect(tarballSlug("plain")).toBe("plain");
  });

  // The manifest's sha256 proves a publish ships the tested bytes only because
  // `npm pack --ignore-scripts` here and `npm publish` later see the same
  // dist/. `npm publish` runs prepare, prepack and prepublishOnly before
  // packing; a workspace that declared one could rewrite dist/ at publish time
  // and the hash would stop describing what the registry receives. postpack
  // runs after the tarball exists but before upload, so it could replace the
  // file outright; nobody should write one, but it is forbidden for the same
  // reason.
  it("no publishable workspace declares a pack-time lifecycle script", () => {
    const packTimeHooks = ["prepare", "prepack", "prepublishOnly", "postpack"];
    for (const { manifest } of publishable) {
      const scripts = Object.keys(
        (manifest as { scripts?: Record<string, string> }).scripts ?? {},
      );
      const declared = scripts.filter((s) => packTimeHooks.includes(s));
      expect(
        declared,
        `${manifest.name} declares ${declared.join(", ")}; npm publish would run it during packing, so the registry tarballs would no longer match the tested bytes`,
      ).toEqual([]);
    }
  });

  // Packs for real into a temp directory so the hashing, naming and manifest
  // logic is exercised on every run, independent of whether `posttest` has
  // produced build/registry-tarballs yet. Restricted to the smallest
  // publishable package: the adapters are multi-megabyte and packing all of
  // them here would double the cost `posttest` already pays. Requires the
  // workspaces to be built (pretest).
  it("writes a manifest whose entries match the tarballs on disk", () => {
    const only = "@aws-amplifygen3/nodejs-server-runtime";
    expect(names).toContain(only);
    const out = mkdtempSync(join(tmpdir(), "pack-registry-"));
    try {
      const manifest = packRegistryTarballs(out, { only: [only] });
      expect(manifest.packages.map((p) => p.name)).toEqual([only]);
      const onDisk = readdirSync(out).sort();
      expect(onDisk).toEqual(
        ["manifest.json", ...manifest.packages.map((p) => p.file)].sort(),
      );
      for (const entry of manifest.packages) {
        expect(entry.file).toBe(
          `${tarballSlug(entry.name)}-${entry.version}.tgz`,
        );
        const bytes = readFileSync(join(out, entry.file));
        expect(bytes.length).toBe(entry.size);
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(
          entry.sha256,
        );
      }
      expect(
        JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")),
      ).toEqual(manifest);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses to clear a directory holding files it does not manage", () => {
    const out = mkdtempSync(join(tmpdir(), "pack-registry-"));
    try {
      writeFileSync(join(out, "keep.txt"), "not ours");
      expect(() => packRegistryTarballs(out)).toThrow(/does not manage/);
      expect(existsSync(join(out, "keep.txt"))).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
