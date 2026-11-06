import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureEsmPackageJson } from "../src/bundler.js";

// The compute entrypoint is ESM in a `.js` file; without `"type": "module"`
// beside it Node reparses after a failed CJS attempt and warns on every cold
// start. Every compute root gets the field, whatever else is already there.
describe("ensureEsmPackageJson", () => {
  const dirs: string[] = [];
  const dir = () => {
    const d = mkdtempSync(join(tmpdir(), "esm-pkg-"));
    dirs.push(d);
    return d;
  };
  afterEach(() =>
    dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })),
  );

  it("creates a minimal package.json when none exists", () => {
    const d = dir();
    ensureEsmPackageJson(d);
    expect(JSON.parse(readFileSync(join(d, "package.json"), "utf-8"))).toEqual({
      type: "module",
    });
  });

  it("keeps an existing manifest's fields and adds type", () => {
    const d = dir();
    writeFileSync(
      join(d, "package.json"),
      JSON.stringify({ name: "app", private: true, scripts: { build: "x" } }),
    );
    ensureEsmPackageJson(d);
    expect(JSON.parse(readFileSync(join(d, "package.json"), "utf-8"))).toEqual({
      name: "app",
      private: true,
      scripts: { build: "x" },
      type: "module",
    });
  });

  it("leaves a manifest that already declares module untouched", () => {
    const d = dir();
    const original = JSON.stringify({ type: "module", name: "x" });
    writeFileSync(join(d, "package.json"), original);
    ensureEsmPackageJson(d);
    expect(readFileSync(join(d, "package.json"), "utf-8")).toBe(original);
  });

  it("replaces an unparseable manifest rather than failing the build", () => {
    const d = dir();
    writeFileSync(join(d, "package.json"), "{not json");
    ensureEsmPackageJson(d);
    expect(JSON.parse(readFileSync(join(d, "package.json"), "utf-8"))).toEqual({
      type: "module",
    });
  });
});
