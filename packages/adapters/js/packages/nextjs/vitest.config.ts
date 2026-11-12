import { defineConfig } from "vitest/config";

const isE2E = process.env.TEST_E2E === "true";
const isIntegration = process.env.TEST_INTEGRATION === "true";

const E2E_TESTS = ["test/e2e/**/*.test.ts", "test/opennext/e2e/**/*.test.ts"];

// Scaffold real apps with a network `npm install`; run only with TEST_INTEGRATION.
const INTEGRATION_TESTS = [
  "test/manifest-snapshot.test.ts",
  "test/opennext/adapter.test.ts",
  "test/opennext/bundle-adapter.test.ts",
  "test/opennext/bundle-isr-adapter.test.ts",
  "test/opennext/manifest-snapshot.test.ts",
  "test/published-package.test.ts",
];

export default defineConfig({
  test: {
    include: isE2E ? E2E_TESTS : ["test/**/*.test.ts"],
    exclude: isE2E
      ? ["**/node_modules/**"]
      : isIntegration
        ? [...E2E_TESTS, "**/node_modules/**"]
        : [...E2E_TESTS, ...INTEGRATION_TESTS, "**/node_modules/**"],
    testTimeout: isE2E ? 300_000 : isIntegration ? 180_000 : 60_000,
  },
});
