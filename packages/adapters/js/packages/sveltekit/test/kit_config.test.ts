import { describe, expect, it } from "vitest";
import type { Builder } from "@sveltejs/kit";
import { kitConfig } from "../src/adapter/kit_config.js";

const kit = {
  appDir: "_app",
  paths: { base: "/docs" },
  files: { assets: "static" },
};

describe("kitConfig", () => {
  it("reads SvelteKit 3's flat config without touching the deprecated getter", () => {
    let getterRead = false;
    const config = {
      ...kit,
      get kit() {
        getterRead = true;
        return kit;
      },
    };
    const builder = { config } as unknown as Builder;
    expect(kitConfig(builder)).toMatchObject(kit);
    expect(getterRead).toBe(false);
  });

  it("reads SvelteKit 2's config.kit", () => {
    const builder = { config: { kit } } as unknown as Builder;
    expect(kitConfig(builder)).toBe(kit);
  });
});
