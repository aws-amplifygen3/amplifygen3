import { defineConfig } from "vitest/config";

const isIntegration = process.env.TEST_INTEGRATION === "true";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: isIntegration ? [] : ["test/manifest-snapshot.test.ts"],
    testTimeout: isIntegration ? 180_000 : 30_000,
  },
});
