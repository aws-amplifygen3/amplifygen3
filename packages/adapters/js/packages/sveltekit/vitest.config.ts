import { defineConfig } from "vitest/config";

const isIntegration = process.env.TEST_INTEGRATION === "true";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: isIntegration
      ? ["**/node_modules/**"]
      : ["**/node_modules/**", "test/manifest-snapshot.test.ts"],
    testTimeout: isIntegration ? 180_000 : 60_000,
  },
});
