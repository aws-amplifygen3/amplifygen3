/**
 * E2E test for `Astro.locals` in `middlewareMode: "edge"`, through the hosting emulator.
 *
 * Builds `edge-locals-e2e-app` (`npm install` + `astro build`, which runs the adapter),
 * serves `.amplify` through the emulator, and checks what the RENDER sees:
 *
 *   - locals middleware set reach the page, and their transport header does not;
 *   - a client-sent locals header is overwritten by middleware, never trusted, and does
 *     not turn the request into an error.
 *
 * The emulator drops middleware request edits to the platform's reserved header names,
 * as the router does, so a transport header under `x-amplify-*` fails this test here
 * rather than only once deployed.
 *
 * Gate: TEST_E2E=true (vitest only collects test/e2e then, and the suite skips itself
 * otherwise).
 */
import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  TestPipelineRunner,
  request,
  startEmulator,
  type PipelineConfig,
  type RunningEmulator,
} from "../../../../test-utils/e2e";
import { astroFrameworkConfig } from "../framework-config";

const fixtureBasePath = path.join(__dirname, "fixtures");
const fixturePath = path.join(fixtureBasePath, "edge-locals-e2e-app");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const pipelineConfig: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 180_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: astroFrameworkConfig,
};

const runner = new TestPipelineRunner(pipelineConfig);

const LOCALS_HEADER = "amplify-astro-locals";

/** A locals header value signed with `key`. */
function signedLocals(locals: unknown, key: string): string {
  const payload = JSON.stringify(locals);
  const signature = createHmac("sha256", key)
    .update(payload)
    .digest("base64url");
  return `${Buffer.from(payload).toString("base64url")}.${signature}`;
}

/** Well-formed, but signed with a key the attacker chose rather than this build's. */
const forgedLocals = (locals: unknown) => signedLocals(locals, "attacker-key");

describe.skipIf(!process.env.TEST_E2E)(
  "Astro edge middleware locals E2E",
  () => {
    let emulator: RunningEmulator | undefined;
    /** This build's own signing key: a value signed with it passes the render's check. */
    let buildKey: string;

    beforeAll(async () => {
      expect(fs.existsSync(fixturePath)).toBe(true);

      const buildResult = await runner.runBuild(fixturePath);
      expect(buildResult.passed, `Install failed: ${buildResult.error}`).toBe(
        true,
      );
      const transformResult = await runner.runTransform(
        fixturePath,
        path.join(fixturePath, ".amplify"),
      );
      expect(
        transformResult.passed,
        `Transform failed: ${transformResult.error}`,
      ).toBe(true);

      const manifest = JSON.parse(
        fs.readFileSync(
          path.join(fixturePath, ".amplify", "deployment-manifest.json"),
          "utf-8",
        ),
      ) as { middleware?: { preCache?: { computeName?: string } } };
      // Edge mode really is in play: middleware is its own compute, ahead of routing.
      expect(manifest.middleware?.preCache?.computeName).toBe("middleware");

      buildKey = fs
        .readFileSync(
          path.join(
            fixturePath,
            ".amplify",
            "compute",
            "default",
            ".amplify-astro-locals-key",
          ),
          "utf-8",
        )
        .trim();

      emulator = await startEmulator({
        emulatorPath,
        outputDir: path.join(fixturePath, ".amplify"),
        cwd: fixturePath,
        logPrefix: "edge-locals-e2e emulator",
      });
    }, 300_000);

    afterAll(async () => {
      await emulator?.stop();
      await runner.cleanup(fixturePath, "");
    });

    it("renders the locals middleware set, without their transport header", async () => {
      const res = await request(`${emulator!.baseUrl}/ssr`);

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("user=[ada:reader]");
      expect(res.body).toContain("stamp=[MW-RAN-/ssr]");
      expect(res.body).toContain("transport=[clean]");
    });

    it("overwrites a client's locals header with middleware's own", async () => {
      const res = await request(`${emulator!.baseUrl}/ssr`, {
        headers: {
          [LOCALS_HEADER]: forgedLocals({
            user: { name: "mallory", role: "admin" },
          }),
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("user=[ada:reader]");
      expect(res.body).not.toContain("mallory");
    });

    it("clears a client's locals header where middleware sets none", async () => {
      const res = await request(`${emulator!.baseUrl}/no-locals`, {
        headers: {
          [LOCALS_HEADER]: forgedLocals({
            user: { name: "mallory", role: "admin" },
          }),
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain("mallory");
      expect(res.body).toContain("transport=[clean]");
    });

    it("clears a replayed value signed with this build's key", async () => {
      // The render would trust this value, so only middleware clearing the header
      // keeps it out: this fails if the clear on a request without locals regresses.
      const res = await request(`${emulator!.baseUrl}/no-locals`, {
        headers: {
          [LOCALS_HEADER]: signedLocals(
            { user: { name: "mallory", role: "admin" } },
            buildKey,
          ),
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("locals=[{}]");
      expect(res.body).not.toContain("mallory");
    });
  },
);
