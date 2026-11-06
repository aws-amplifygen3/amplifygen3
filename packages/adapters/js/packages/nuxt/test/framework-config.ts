import { FrameworkConfig } from "../../../test-utils/e2e";
import { build } from "../src";

export const nuxtFrameworkConfig: FrameworkConfig = {
  name: "Nuxt",
  buildCommand: "npm install && npx nuxt build",
  buildOutputDir: ".output",
  cleanupDirs: [
    ".output",
    ".amplify",
    "node_modules",
    "package-lock.json",
    ".nuxt",
  ],
  fixtureMarkers: {
    packageDep: "nuxt",
    configFiles: ["nuxt.config.ts", "nuxt.config.js"],
  },
  async transform(appRoot: string, _outputDir: string): Promise<void> {
    await build(appRoot);
  },
};
