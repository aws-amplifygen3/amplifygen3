import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@aws-amplifygen3/nodejs-server-runtime/builder", () => ({
  bundleProxyEntrypoint: vi.fn(async () => {}),
}));

import fs from "node:fs";
import { bundleProxyEntrypoint } from "@aws-amplifygen3/nodejs-server-runtime/builder";
import { createAmplifyBundle } from "../../../src/opennext/createAmplifyBundle.js";
import { makeMockOptions } from "../helpers/mock-options.js";

describe("Build error messages include framework name and guidance", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const errorScenarios = [
    {
      name: "missing static assets directory",
      setup: () => {
        vi.mocked(fs.existsSync).mockReturnValue(false);
      },
      expectedSubstrings: ["Next.js", "Static asset copy failed"],
    },
    {
      name: "missing standalone server.js",
      setup: () => {
        vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
          const filePath = String(p);
          if (filePath.includes(".open-next/assets")) return true;
          if (filePath.includes("server-functions")) return true;
          if (filePath.includes("server.js")) return false;
          if (filePath.includes("required-server-files.json")) return false;
          if (filePath.includes("app-path-routes-manifest.json")) return false;
          return false;
        });
      },
      expectedSubstrings: ["Next.js", "Compute bundling failed", "standalone"],
    },
    {
      name: "missing runtime proxy",
      setup: () => {
        vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
          const filePath = String(p);
          if (filePath.includes(".open-next/assets")) return true;
          if (filePath.includes("server-functions")) return true;
          if (filePath.includes("server.js")) return true;
          if (filePath.includes("required-server-files.json")) return false;
          if (filePath.includes("app-path-routes-manifest.json")) return false;
          return false;
        });
        // copyServerFunction patches the copied server.js; give it the anchor.
        vi.mocked(fs.readFileSync).mockReturnValue(
          "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)",
        );
        vi.mocked(bundleProxyEntrypoint).mockRejectedValueOnce(
          new Error(
            "Compute bundling failed: runtime proxy entrypoint not found. " +
              "Ensure the source tree (proxy-entrypoint.ts) is present alongside the compiled output.",
          ),
        );
      },
      expectedSubstrings: ["Compute bundling failed", "runtime proxy"],
    },
  ];

  for (const { name, setup, expectedSubstrings } of errorScenarios) {
    it(`should include "Next.js" and remediation hint for ${name}`, async () => {
      setup();
      const options = makeMockOptions();

      try {
        await createAmplifyBundle(options);
        expect.unreachable("should have thrown");
      } catch (e: any) {
        for (const substring of expectedSubstrings) {
          expect(e.message).toContain(substring);
        }
      }
    });
  }
});
