import { execSync } from "child_process";
import type { FrameworkConfig } from "../../../test-utils/e2e";

export const viteFrameworkConfig: FrameworkConfig = {
  name: "Vite",
  buildCommand: "npm install",
  buildOutputDir: "node_modules",
  cleanupDirs: ["dist", ".amplify", "node_modules", "package-lock.json"],
  fixtureMarkers: {
    packageDep: "vite",
    configFiles: ["vite.config.mjs", "vite.config.ts", "vite.config.js"],
  },
  async transform(appRoot: string): Promise<void> {
    execSync("npx vite build", {
      cwd: appRoot,
      timeout: 120_000,
      stdio: "pipe",
    });
  },
};
