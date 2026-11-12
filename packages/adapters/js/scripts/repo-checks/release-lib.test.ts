import { describe, it, expect } from "vitest";
import {
  distTagFor,
  publishedFromView,
  topologicalOrder,
} from "../release-lib.mjs";

describe("release decisions", () => {
  it("orders workspaces after the workspaces they depend on", () => {
    const ws = (
      name: string,
      deps: Record<string, string> = {},
      peers: Record<string, string> = {},
    ) => ({
      name,
      manifest: { dependencies: deps, peerDependencies: peers },
    });
    const order = topologicalOrder([
      ws("@s/adapter-a", { "@s/runtime": "^1", "@s/manifest": "^1" }),
      ws("@s/runtime", { "@s/manifest": "^1" }),
      ws("@s/adapter-b", {}, { "@s/manifest": "^1" }),
      ws("@s/manifest"),
    ]).map((w) => w.name);
    expect(order.indexOf("@s/manifest")).toBeLessThan(
      order.indexOf("@s/runtime"),
    );
    expect(order.indexOf("@s/runtime")).toBeLessThan(
      order.indexOf("@s/adapter-a"),
    );
    expect(order.indexOf("@s/manifest")).toBeLessThan(
      order.indexOf("@s/adapter-b"),
    );
    expect(order).toHaveLength(4);
  });

  it("refuses a dependency cycle", () => {
    expect(() =>
      topologicalOrder([
        { name: "a", manifest: { dependencies: { b: "1" } } },
        { name: "b", manifest: { dependencies: { a: "1" } } },
      ]),
    ).toThrow(/cycle/);
  });

  it("counts a version as published only when the registry names it back", () => {
    expect(publishedFromView("1.2.3", { ok: true, out: '"1.2.3"' })).toBe(true);
    // Known package, unknown version on an npm that exits 0 with no output.
    expect(publishedFromView("1.2.3", { ok: true, out: "" })).toBe(false);
    expect(publishedFromView("1.2.3", { ok: true, out: '""' })).toBe(false);
    expect(publishedFromView("1.2.3", { ok: true, out: "[]" })).toBe(false);
    // E404 path.
    expect(
      publishedFromView("1.2.3", { ok: false, missing: true } as never),
    ).toBe(false);
    // A different version echoed back is not this version.
    expect(publishedFromView("1.2.3", { ok: true, out: '"1.2.2"' })).toBe(
      false,
    );
  });

  it("computes the dist-tag from the live latest, never typed", () => {
    expect(distTagFor("0.1.0", undefined)).toBe("latest"); // first version ever
    expect(distTagFor("1.3.0", "1.2.9")).toBe("latest");
    expect(distTagFor("1.2.9", "1.2.9")).toBe("latest"); // re-run on the same version
    expect(distTagFor("1.2.4", "2.0.1")).toBe("latest-1"); // back-release
    expect(distTagFor("0.1.11", "0.1.10")).toBe("latest");
  });
});
