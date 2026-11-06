import type { FrameworkConfig } from "../../../test-utils/e2e";
import { execSync } from "child_process";
import * as path from "path";
import * as fs from "fs";
import adapter from "../src/adapter";
import {
  DEFAULT_BUNDLER,
  nextBuildCommand,
  type Bundler,
} from "./helpers/scaffold-fixture";

export function createNextjsAdapterFrameworkConfig(
  bundler: Bundler = DEFAULT_BUNDLER,
): FrameworkConfig {
  const buildCommand = nextBuildCommand(bundler);

  return {
    name: "Next.js (>=16.2)",
    buildCommand: "npm install",
    buildOutputDir: "node_modules",
    cleanupDirs: [".next", ".amplify", "node_modules", "package-lock.json"],
    fixtureMarkers: {
      packageDep: "next",
      configFiles: ["next.config.js", "next.config.ts", "next.config.mjs"],
    },
    async transform(appRoot: string, outputDir: string): Promise<void> {
      // Run next build (produces .next/standalone)
      execSync(buildCommand, {
        cwd: appRoot,
        timeout: 120_000,
        stdio: "pipe",
      });

      // Read the build manifests to construct a minimal BuildContext
      const distDir = path.join(appRoot, ".next");
      const buildId = fs
        .readFileSync(path.join(distDir, "BUILD_ID"), "utf-8")
        .trim();

      const routesManifest = JSON.parse(
        fs.readFileSync(path.join(distDir, "routes-manifest.json"), "utf-8"),
      );

      const prerenderManifest = JSON.parse(
        fs.readFileSync(path.join(distDir, "prerender-manifest.json"), "utf-8"),
      );

      // Determine Next.js version
      const nextPkgPath = path.join(
        appRoot,
        "node_modules",
        "next",
        "package.json",
      );
      const nextVersion = JSON.parse(
        fs.readFileSync(nextPkgPath, "utf-8"),
      ).version;

      // Read next.config.js
      const nextConfigPath = path.join(appRoot, "next.config.js");
      const config = require(nextConfigPath);

      // Construct a minimal BuildContext
      const ctx = {
        routing: {
          beforeMiddleware: [],
          beforeFiles: routesManifest.rewrites?.beforeFiles || [],
          afterFiles: routesManifest.rewrites?.afterFiles || [],
          // Next's adapter API hands `onBuildComplete` routes carrying
          // `sourceRegex`; routes-manifest.json spells the same value
          // `namedRegex`/`regex`. Without this rename the manifest generator
          // emits routes with no `source` and validation rejects them, but only
          // for a fixture that HAS a dynamic segment.
          dynamicRoutes: (routesManifest.dynamicRoutes || []).map(
            (route: Record<string, unknown>) => ({
              ...route,
              sourceRegex: route.namedRegex ?? route.regex,
            }),
          ),
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
          rsc: routesManifest.rsc || {
            header: "RSC",
            varyHeader: "RSC, Next-Router-State-Tree, Next-Router-Prefetch",
            contentTypeHeader: "text/x-component",
            prefetchHeader: "Next-Router-Prefetch",
            suffixes: {
              static: ".rsc",
              dynamic: "",
              prefetch: ".prefetch.rsc",
            },
          },
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
          middleware: undefined,
        },
        projectDir: appRoot,
        repoRoot: appRoot,
        distDir,
        config: config || {},
        nextVersion,
        buildId,
      };

      await adapter.onBuildComplete(ctx as any);
    },
  };
}

export const nextjsAdapterFrameworkConfig: FrameworkConfig =
  createNextjsAdapterFrameworkConfig();
