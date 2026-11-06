import { FrameworkConfig } from "../../../../test-utils/e2e";
import { build } from "../../src/opennext";

export const opennextFrameworkConfig: FrameworkConfig = {
  name: "OpenNext",
  buildCommand: "npm install",
  buildOutputDir: "node_modules",
  cleanupDirs: [".next", ".amplify", "node_modules", "package-lock.json"],
  fixtureMarkers: {
    packageDep: "next",
    configFiles: [
      "open-next.config.ts",
      "open-next.config.js",
      "open-next.config.mjs",
    ],
  },
  async transform(appRoot: string, _outputDir: string): Promise<void> {
    await build(appRoot);
  },
};
