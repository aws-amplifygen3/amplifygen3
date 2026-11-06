import { describe, expect, it } from "vitest";
import definePreset from "../src/preset.js";

const preset = definePreset() as Record<string, any>;

describe("Nitro preset", () => {
  it("extends node-server and relocates output under .amplify", () => {
    expect(preset.extends).toBe("node-server");
    expect(preset.output?.serverDir).toBe("{{ output.dir }}/compute/default");
  });

  it("previews with the entry name the compiled hook produces (index.js), not node-server's index.mjs", () => {
    // compiled-hook.ts renames index.mjs → index.js and the manifest declares
    // `entrypoint: "index.js"`; the inherited hint must agree or it names a
    // file that does not exist.
    expect(preset.commands?.preview).toBe(
      "node {{ output.serverDir }}/index.js",
    );
  });
});
