import type * as buildHelper from "@opennextjs/aws/build/helper.js";

export function makeMockOptions(
  overrides?: Partial<buildHelper.BuildOptions>,
): buildHelper.BuildOptions {
  return {
    appPath: "/app",
    outputDir: "/app/.open-next",
    appBuildOutputPath: "/app",
    monorepoRoot: "/app",
    buildDir: "/app/.open-next/.build",
    nextVersion: "15.0.0",
    ...overrides,
  } as buildHelper.BuildOptions;
}
