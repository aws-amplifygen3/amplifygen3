import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import { isPackageName } from "../src/adapter/compute_generator";

/**
 * The import scan is a regex over JS text, and its second pass runs over the
 * COPIED node_modules — minified third-party bundles. There a quote that closes
 * one string can look like the quote that opens a specifier, so the capture is a
 * slice of code. Real captures from a real build of `node-fetch-native` are below.
 *
 * Those reached the copy step and printed `Could not resolve package "..." —
 * skipping`, which is the same warning a genuinely missing dependency produces —
 * so the noise hid the signal.
 */
describe("isPackageName", () => {
  it("accepts real package names, scoped and unscoped", () => {
    for (const name of [
      "astro",
      "node-fetch-native",
      "@astrojs/internal-helpers",
      "@aws-sdk/client-s3",
      "lodash.merge",
      "some_pkg",
      "MixedCaseLegacy",
    ]) {
      expect(isPackageName(name), name).toBe(true);
    }
  });

  it("rejects the code slices minified bundles produce", () => {
    // Verbatim from a build of the SSR fixture.
    for (const junk of [
      '"),w(V.prototype.cancel,',
      '"));let o,a;const p=I((_,S)=>{o=_,a=S});return ut(this,{_chunkSteps:u(_',
      "+NA,{cause:yA})}if(cA.username||cA.password)throw new TypeError(",
    ]) {
      expect(isPackageName(junk), junk.slice(0, 24)).toBe(false);
    }
  });

  it("rejects other shapes a name can never take", () => {
    for (const bad of ["", " leading-space", "has space", "a".repeat(215)]) {
      expect(isPackageName(bad), JSON.stringify(bad.slice(0, 20))).toBe(false);
    }
  });
});

/**
 * The filter has to run on BOTH scans. `resolveUndeclaredDeps` reparses the COPIED
 * node_modules — the pass that actually walks minified third-party bundles — so
 * filtering only the first scan would leave the bogus warnings in place, burying
 * real missing-dependency warnings.
 */
describe("both scanners filter", () => {
  it("guards every place a captured specifier becomes a package name", async () => {
    const source = await fs.readFile(
      new URL("../src/adapter/compute_generator.ts", import.meta.url),
      "utf-8",
    );

    const additions = source.match(/packages\.add\(pkgName\)/g) ?? [];
    const guarded = source.match(/isPackageName\(pkgName\)/g) ?? [];

    expect(additions.length).toBeGreaterThan(0);
    expect(guarded.length).toBe(additions.length);
  });
});
