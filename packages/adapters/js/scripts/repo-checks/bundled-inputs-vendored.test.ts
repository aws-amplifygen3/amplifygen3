import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { bundledInputs } from "../bundled-inputs.mjs";

/**
 * A bundling package can vendor registry packages it declares only as
 * devDependencies, named in `amplifyVendoredDependencies`, so they are not
 * installed a second time at the consumer's top level. The bundled-inputs
 * closure must still follow them: a lockfile change to a vendored package
 * changes the published bytes and needs a changeset.
 */
describe("bundledInputs with amplifyVendoredDependencies", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function fixture(manifest: object) {
    root = mkdtempSync(join(tmpdir(), "bundled-inputs-"));
    mkdirSync(join(root, "packages", "a"), { recursive: true });
    writeFileSync(
      join(root, "packages", "a", "package.json"),
      JSON.stringify({ name: "a", version: "1.0.0", ...manifest }),
    );
    return {
      packages: {
        "packages/a": { version: "1.0.0" },
        "node_modules/vendored": {
          version: "2.0.0",
          dependencies: { transitive: "^3" },
        },
        "node_modules/transitive": { version: "3.1.0" },
        "node_modules/build-tool": { version: "5.0.0" },
      },
    };
  }

  it("follows a vendored devDependency and its dependencies", () => {
    const lock = fixture({
      devDependencies: { vendored: "^2", "build-tool": "^5" },
      amplifyVendoredDependencies: ["vendored"],
    });
    expect(bundledInputs(lock, "packages/a", root)).toEqual([
      "node_modules/transitive@3.1.0",
      "node_modules/vendored@2.0.0",
    ]);
  });

  it("still ignores devDependencies that are not vendored", () => {
    const lock = fixture({ devDependencies: { "build-tool": "^5" } });
    expect(bundledInputs(lock, "packages/a", root)).toEqual([]);
  });
});
