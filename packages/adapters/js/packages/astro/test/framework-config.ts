import type { FrameworkConfig } from "../../../test-utils/e2e";
import { execSync } from "child_process";

export const astroFrameworkConfig: FrameworkConfig = {
  name: "Astro",
  buildCommand: "npm install",
  buildOutputDir: "node_modules",
  cleanupDirs: ["dist", ".amplify", "node_modules", "package-lock.json"],
  fixtureMarkers: {
    packageDep: "astro",
    configFiles: ["astro.config.mjs", "astro.config.ts", "astro.config.js"],
  },
  async transform(appRoot: string): Promise<void> {
    // The fixture uses `file:../../..` to reference the adapter package.
    // `npm install` resolves it, and `astro build` invokes the adapter hooks
    // directly via `amplifyAdapter()`, producing .amplify/.
    execSync("npx astro build", {
      cwd: appRoot,
      timeout: 60_000,
      stdio: "pipe",
    });
  },
};
