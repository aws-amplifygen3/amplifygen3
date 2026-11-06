import { describe, it, expect } from "vitest";
import { validateHostingManifest } from "../../src/validate.js";
import type { ComputeRuntime } from "../../src/types.js";

/**
 * Validation schema rejects removed runtimes
 *
 * For any hosting manifest that is otherwise valid but contains a compute entry
 * with runtime "NodeJs-22.x" or "NextJs-15.x", the validateHostingManifest() function
 * SHALL throw a validation error. Conversely, for any hosting manifest with compute
 * entries using only "NodeJs-24.x", validation SHALL succeed.
 */

// --- Helpers ---

/**
 * Build a minimal valid hosting manifest with the given compute entries.
 * Each entry in `computes` maps a compute name to a runtime string.
 */
function buildManifest(computes: Record<string, string>) {
  const computeSection: Record<string, unknown> = {};
  for (const [name, runtime] of Object.entries(computes)) {
    computeSection[name] = {
      runtime,
      directory: ".amplify/server",
      entrypoint: "index.mjs",
    };
  }

  return {
    version: 1,
    routes: [
      {
        source: "^/.*$",
        fallback: { kind: "static" },
      },
    ],
    compute: computeSection,
    staticAssets: ".amplify/static",
  };
}

// --- Valid runtimes ---

const validRuntimes: ComputeRuntime[] = ["NodeJs-24.x"];

// --- Removed runtimes ---

const removedRuntimes = ["NodeJs-22.x", "NextJs-15.x"];

// --- Test input variations ---

/** Varying compute names to ensure the property holds regardless of key naming */
const computeNames = [
  "default",
  "server",
  "middleware",
  "ssr",
  "api-handler",
  "compute-0",
  "my-function",
  "worker",
];

// --- Property Tests ---

describe("Validation schema rejects removed runtimes", () => {
  /**
   */
  describe("manifests with valid runtimes pass validation", () => {
    // Single compute entry with each valid runtime
    for (const runtime of validRuntimes) {
      for (const name of computeNames) {
        it(`accepts manifest with compute "${name}" using runtime "${runtime}"`, () => {
          const manifest = buildManifest({ [name]: runtime });
          expect(() => validateHostingManifest(manifest)).not.toThrow();
        });
      }
    }

    it("accepts manifest with many compute entries all using NodeJs-24.x", () => {
      const computes: Record<string, string> = {};
      for (const name of computeNames) {
        computes[name] = "NodeJs-24.x";
      }
      const manifest = buildManifest(computes);
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });

    it("accepts manifest with many compute entries mixing valid runtimes", () => {
      const computes: Record<string, string> = {};
      for (let i = 0; i < computeNames.length; i++) {
        computes[computeNames[i]] = validRuntimes[i % validRuntimes.length];
      }
      const manifest = buildManifest(computes);
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });
  });

  describe("manifests with removed runtimes are rejected", () => {
    for (const removedRuntime of removedRuntimes) {
      // Single compute entry with removed runtime, varying compute names
      for (const name of computeNames) {
        it(`rejects manifest with compute "${name}" using removed runtime "${removedRuntime}"`, () => {
          const manifest = buildManifest({ [name]: removedRuntime });
          expect(() => validateHostingManifest(manifest)).toThrow(/invalid/i);
        });
      }

      // Mixed: one valid + one removed
      it(`rejects manifest when "${removedRuntime}" is used alongside valid ones`, () => {
        const manifest = buildManifest({
          default: "NodeJs-24.x",
          middleware: removedRuntime,
        });
        expect(() => validateHostingManifest(manifest)).toThrow(/invalid/i);
      });

      // All entries use removed runtime
      it(`rejects manifest when all compute entries use "${removedRuntime}"`, () => {
        const computes: Record<string, string> = {};
        for (const name of computeNames) {
          computes[name] = removedRuntime;
        }
        const manifest = buildManifest(computes);
        expect(() => validateHostingManifest(manifest)).toThrow(/invalid/i);
      });
    }
  });

  describe("manifests with other arbitrary invalid runtimes are rejected", () => {
    const invalidRuntimes = [
      "NodeJs-20.x",
      "NodeJs-18.x",
      "NodeJs-26.x",
      "nodejs24.x",
      "node24",
      "Python-3.12",
      "",
      "NODEJS-24.X",
    ];

    for (const runtime of invalidRuntimes) {
      it(`rejects manifest with invalid runtime "${runtime}"`, () => {
        const manifest = buildManifest({ default: runtime });
        expect(() => validateHostingManifest(manifest)).toThrow(/invalid/i);
      });
    }
  });
});
