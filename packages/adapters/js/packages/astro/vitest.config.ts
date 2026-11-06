import { defineConfig } from "vitest/config";

const isE2E = process.env.TEST_E2E === "true";

export default defineConfig({
  test: {
    include: isE2E ? ["test/e2e/**/*.test.ts"] : ["test/**/*.test.ts"],
    exclude: isE2E
      ? ["**/node_modules/**"]
      : ["test/e2e/**/*.test.ts", "**/node_modules/**"],
    testTimeout: isE2E ? 300_000 : 60_000,
  },
});
