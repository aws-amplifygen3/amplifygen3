/**
 * Integration tests for ISR cache handler build pipeline.
 *
 * Scaffolds real Next.js apps in temp directories, runs the full adapter build,
 * and verifies the output structure contains the injected cache handler.
 *
 * Gate: TEST_INTEGRATION=true
 *
 * Requirements: 13.1–13.5
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  TestPipelineRunner,
  TempDirManager,
  type PipelineConfig,
} from "../../../../../test-utils/e2e";
import { opennextFrameworkConfig } from "../framework-config";

const fixtureBasePath = path.join(__dirname, "..", "fixtures");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const pipelineConfig: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 180_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: opennextFrameworkConfig,
};

const runner = new TestPipelineRunner(pipelineConfig);
const tempDirManager = new TempDirManager();

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function scaffoldIsrApp(appDir: string) {
  writeFile(
    path.join(appDir, "package.json"),
    JSON.stringify(
      {
        name: "test-isr-app",
        private: true,
        scripts: { build: "next build" },
        dependencies: {
          next: "^15.0.0",
          react: "^19.0.0",
          "react-dom": "^19.0.0",
        },
      },
      null,
      2,
    ),
  );

  writeFile(
    path.join(appDir, "open-next.config.ts"),
    `const config = {
  default: {
    override: {
      wrapper: "node",
      converter: "node",
    },
  },
};
export default config;
`,
  );

  writeFile(
    path.join(appDir, "next.config.js"),
    `/** @type {import('next').NextConfig} */
module.exports = {
  output: "standalone",
  generateBuildId: () => "test-build-id",
  outputFileTracingRoot: __dirname,
  eslint: { ignoreDuringBuilds: true },
  typescript: { ignoreBuildErrors: true },
};
`,
  );

  writeFile(
    path.join(appDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "es2017",
          lib: ["dom", "dom.iterable", "esnext"],
          allowJs: true,
          skipLibCheck: true,
          strict: false,
          noEmit: true,
          esModuleInterop: true,
          module: "esnext",
          moduleResolution: "bundler",
          resolveJsonModule: true,
          isolatedModules: true,
          jsx: "preserve",
          incremental: true,
          plugins: [{ name: "next" }],
          paths: { "@/*": ["./*"] },
        },
        include: ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
        exclude: ["node_modules"],
      },
      null,
      2,
    ),
  );

  writeFile(
    path.join(appDir, "app", "layout.tsx"),
    `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
  );

  writeFile(
    path.join(appDir, "app", "page.tsx"),
    `export const revalidate = 60;

export default function Home() {
  return <div>ISR Page - rendered at {Date.now()}</div>;
}
`,
  );
}

function scaffoldIsrAppWithCustomCacheHandler(appDir: string) {
  writeFile(
    path.join(appDir, "package.json"),
    JSON.stringify(
      {
        name: "test-isr-custom-handler-app",
        private: true,
        scripts: { build: "next build" },
        dependencies: {
          next: "^15.0.0",
          react: "^19.0.0",
          "react-dom": "^19.0.0",
        },
      },
      null,
      2,
    ),
  );

  writeFile(
    path.join(appDir, "my-cache-handler.js"),
    `module.exports = class CustomCacheHandler {
  async get(key) { return null; }
  async set(key, data) {}
  async revalidateTag(tags) {}
  resetRequestCache() {}
};
`,
  );

  writeFile(
    path.join(appDir, "next.config.js"),
    `const path = require("path");
/** @type {import('next').NextConfig} */
module.exports = {
  output: "standalone",
  generateBuildId: () => "test-build-id",
  outputFileTracingRoot: __dirname,
  eslint: { ignoreDuringBuilds: true },
  typescript: { ignoreBuildErrors: true },
  cacheHandler: path.resolve(__dirname, "my-cache-handler.js"),
  cacheMaxMemorySize: 100,
};
`,
  );

  writeFile(
    path.join(appDir, "open-next.config.ts"),
    `const config = {
  default: {
    override: {
      wrapper: "node",
      converter: "node",
    },
  },
};
export default config;
`,
  );

  writeFile(
    path.join(appDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "es2017",
          lib: ["dom", "dom.iterable", "esnext"],
          allowJs: true,
          skipLibCheck: true,
          strict: false,
          noEmit: true,
          esModuleInterop: true,
          module: "esnext",
          moduleResolution: "bundler",
          resolveJsonModule: true,
          isolatedModules: true,
          jsx: "preserve",
          incremental: true,
          plugins: [{ name: "next" }],
          paths: { "@/*": ["./*"] },
        },
        include: ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
        exclude: ["node_modules"],
      },
      null,
      2,
    ),
  );

  writeFile(
    path.join(appDir, "app", "layout.tsx"),
    `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
  );

  writeFile(
    path.join(appDir, "app", "page.tsx"),
    `export const revalidate = 60;

export default function Home() {
  return <div>ISR Page with custom handler</div>;
}
`,
  );
}

describe.skipIf(!process.env.TEST_INTEGRATION)(
  "ISR Cache Handler Integration Tests",
  () => {
    describe("ISR app without custom cache handler", () => {
      let appDir: string;
      let amplifyOutputDir: string;

      beforeAll(async () => {
        appDir = await tempDirManager.create("isr-integration-");
        scaffoldIsrApp(appDir);
        amplifyOutputDir = path.join(appDir, ".amplify");

        const buildResult = await runner.runBuild(appDir);
        expect(buildResult.passed, `Install failed: ${buildResult.error}`).toBe(
          true,
        );

        const transformResult = await runner.runTransform(
          appDir,
          amplifyOutputDir,
        );
        expect(
          transformResult.passed,
          `Transform failed: ${transformResult.error}`,
        ).toBe(true);
      }, 240_000);

      afterAll(async () => {
        await tempDirManager.cleanup(appDir);
      });

      it("bundles isr-cache-handler.cjs into the compute output", () => {
        const computeDir = path.join(amplifyOutputDir, "compute", "default");
        expect(
          fs.existsSync(computeDir),
          "compute/default directory should exist",
        ).toBe(true);

        const handlerFiles = findFilesRecursive(
          computeDir,
          "isr-cache-handler.cjs",
        );
        expect(
          handlerFiles.length,
          "isr-cache-handler.cjs should exist in compute output",
        ).toBeGreaterThan(0);
      });

      it("injects cacheHandler path into required-server-files.json", () => {
        const computeDir = path.join(amplifyOutputDir, "compute", "default");
        const requiredServerFiles = findFilesRecursive(
          computeDir,
          "required-server-files.json",
        );
        expect(
          requiredServerFiles.length,
          "required-server-files.json should exist",
        ).toBeGreaterThan(0);

        const data = JSON.parse(
          fs.readFileSync(requiredServerFiles[0], "utf-8"),
        );
        expect(data.config).toBeDefined();
        expect(data.config.cacheHandler).toBeDefined();
        expect(data.config.cacheHandler).toContain("isr-cache-handler.cjs");
      });

      it("sets cacheMaxMemorySize to 0 in resolved configuration", () => {
        const computeDir = path.join(amplifyOutputDir, "compute", "default");
        const requiredServerFiles = findFilesRecursive(
          computeDir,
          "required-server-files.json",
        );
        expect(requiredServerFiles.length).toBeGreaterThan(0);

        const data = JSON.parse(
          fs.readFileSync(requiredServerFiles[0], "utf-8"),
        );
        expect(data.config.cacheMaxMemorySize).toBe(0);
      });

      it("patches the inlined config in standalone server.js so the handler runs at runtime", () => {
        const computeDir = path.join(amplifyOutputDir, "compute", "default");
        const serverFiles = findFilesRecursive(computeDir, "server.js");
        expect(
          serverFiles.length,
          "standalone server.js should exist in compute output",
        ).toBeGreaterThan(0);

        const standaloneServer = serverFiles
          .map((f) => fs.readFileSync(f, "utf-8"))
          .find((c) => c.includes("__NEXT_PRIVATE_STANDALONE_CONFIG"));
        expect(
          standaloneServer,
          "a server.js with the inlined __NEXT_PRIVATE_STANDALONE_CONFIG should exist",
        ).toBeDefined();

        expect(
          standaloneServer!,
          "server.js should reference the injected cache handler",
        ).toContain("isr-cache-handler.cjs");
        expect(standaloneServer!).toMatch(/cacheHandler\s*=/);
        expect(standaloneServer!).toMatch(/cacheMaxMemorySize\s*=\s*0/);
      });
    });

    describe("ISR app with pre-existing custom cache handler", () => {
      let appDir: string;
      let amplifyOutputDir: string;

      beforeAll(async () => {
        appDir = await tempDirManager.create("isr-custom-handler-");
        scaffoldIsrAppWithCustomCacheHandler(appDir);
        amplifyOutputDir = path.join(appDir, ".amplify");

        const buildResult = await runner.runBuild(appDir);
        expect(buildResult.passed, `Install failed: ${buildResult.error}`).toBe(
          true,
        );

        const transformResult = await runner.runTransform(
          appDir,
          amplifyOutputDir,
        );
        expect(
          transformResult.passed,
          `Transform failed: ${transformResult.error}`,
        ).toBe(true);
      }, 240_000);

      afterAll(async () => {
        await tempDirManager.cleanup(appDir);
      });

      it("does NOT override the customer's custom cacheHandler", () => {
        const computeDir = path.join(amplifyOutputDir, "compute", "default");
        const requiredServerFiles = findFilesRecursive(
          computeDir,
          "required-server-files.json",
        );
        expect(requiredServerFiles.length).toBeGreaterThan(0);

        const data = JSON.parse(
          fs.readFileSync(requiredServerFiles[0], "utf-8"),
        );

        expect(data.config).toBeDefined();
        expect(data.config.cacheHandler).toBeDefined();
        expect(data.config.cacheHandler).not.toContain("isr-cache-handler.cjs");
      });

      it("does NOT set cacheMaxMemorySize to 0 when customer has custom handler", () => {
        const computeDir = path.join(amplifyOutputDir, "compute", "default");
        const requiredServerFiles = findFilesRecursive(
          computeDir,
          "required-server-files.json",
        );
        expect(requiredServerFiles.length).toBeGreaterThan(0);

        const data = JSON.parse(
          fs.readFileSync(requiredServerFiles[0], "utf-8"),
        );

        expect(data.config).toBeDefined();
        expect(data.config.cacheMaxMemorySize).toBeDefined();
        expect(data.config.cacheMaxMemorySize).not.toBe(0);
      });
    });
  },
);

function findFilesRecursive(dir: string, filename: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findFilesRecursive(fullPath, filename));
    } else if (entry.name === filename) {
      results.push(fullPath);
    }
  }
  return results;
}
