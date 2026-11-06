# E2E test utilities

Shared, framework-agnostic E2E test pipeline for Amplify adapters. Handles fixture discovery, build orchestration, hosting emulator testing, and cleanup.

These helpers are test-only. They are not an npm package or a workspace: adapter tests import them by relative path, and the root `npm run typecheck` type-checks them.

## Pipeline

```
discover fixtures → install deps → build/transform → emulate → cleanup
```

The `TestPipelineRunner` discovers fixture apps from a directory, builds them using the adapter, starts the hosting emulator against the output, and verifies the app is servable.

## Running tests

From the repository root:

```bash
# Next.js adapter (native and OpenNext compatibility paths)
npm run test:e2e --workspace=packages/nextjs
```

## Onboarding a new adapter

### 1. Create a framework config

In your adapter package, create `test/framework-config.ts`:

```ts
import { FrameworkConfig } from "../../../test-utils/e2e";

export const myFrameworkConfig: FrameworkConfig = {
  name: "MyFramework",
  buildCommand: "npm install", // command to prep the fixture
  buildOutputDir: "node_modules", // directory that must exist after buildCommand
  cleanupDirs: ["dist", ".amplify", "node_modules", "package-lock.json"],
  fixtureMarkers: {
    packageDep: "my-framework", // dependency in fixture's package.json
    configFiles: ["my-framework.config.ts", "my-framework.config.js"],
  },
  async transform(appRoot: string, outputDir: string): Promise<void> {
    // Call your adapter's build/transform function
  },
};
```

### 2. Create fixtures

Add fixture apps under `test/fixtures/`. Each fixture must be an app that uses the specified framework.
Meaning, at a minimum, each fixture must have:

- A `package.json` with the framework as a dependency
- At least one of the `configFiles`

### 3. Create the test file

Create `test/e2e/pipeline.test.ts`:

```ts
import * as path from "path";
import { describe, it, expect, afterAll } from "vitest";
import {
  TestPipelineRunner,
  TempDirManager,
  PipelineConfig,
} from "../../../../test-utils/e2e";
import { myFrameworkConfig } from "../framework-config";

const fixtureBasePath = path.join(__dirname, "..", "fixtures");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const config: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 120_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: myFrameworkConfig,
};

const runner = new TestPipelineRunner(config);
const fixtures = runner.discoverFixtures();

describe("E2E", () => {
  for (const fixturePath of fixtures) {
    const name = path.basename(fixturePath);
    describe(name, () => {
      it("should install deps", async () => {
        expect((await runner.runBuild(fixturePath)).passed).toBe(true);
      });
      it("should transform", async () => {
        expect(
          (
            await runner.runTransform(
              fixturePath,
              path.join(fixturePath, ".amplify"),
            )
          ).passed,
        ).toBe(true);
      });
      it("should serve via emulator", async () => {
        expect((await runner.runEmulator(fixturePath)).passed).toBe(true);
      });
    });
  }
});
```

### 4. Add a vitest config and script

Create `vitest.config.ts` in your package root:

```ts
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { include: ["test/e2e/**/*.test.ts"], testTimeout: 300_000 },
});
```

Ensure your `package.json` has:

```json
"scripts": {
  "test:integration": "vitest run"
}
```

New fixtures added to `test/fixtures/` are automatically discovered — no test code changes needed.

## Checking individual routes

`runEmulator` only sends `GET /`. To check individual routes, start one emulator for the suite with `startEmulator` and send requests with `request`, which does not follow redirects:

```ts
import { startEmulator, request } from "../../../../test-utils/e2e";

const emulator = await startEmulator({
  emulatorPath,
  outputDir: path.join(fixturePath, ".amplify"),
  cwd: fixturePath,
});
const res = await request(`${emulator.baseUrl}/old-home`);
expect(res.statusCode).toBe(308);
await emulator.stop();
```
