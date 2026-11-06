import { describe, expect, it } from "vitest";

import * as adapter from "./adapter.js";
import * as index from "./index.js";

/**
 * The bundle entry is `adapter.ts`, and `dist/bundle/adapter.mjs` is the artifact
 * consumers load. A public runtime export added to `index.ts` but not re-exported
 * here is absent from that bundle, which only fails when a consumer imports it.
 */
describe("adapter bundle entry", () => {
  it("re-exports every public runtime export of the package entry", () => {
    expect(Object.keys(adapter).sort()).toEqual(Object.keys(index).sort());
  });

  it("exposes packageServer as a callable", () => {
    expect(typeof adapter.packageServer).toBe("function");
  });

  it("exposes the adapter name", () => {
    expect(adapter.ADAPTER_NAME).toBe(index.ADAPTER_NAME);
  });
});
