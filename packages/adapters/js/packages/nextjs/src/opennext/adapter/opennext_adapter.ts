import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import {
  validateFilepaths,
  assertValidFilepaths,
} from "../filepath-validator.js";
import * as buildHelper from "@opennextjs/aws/build/helper.js";
import logger from "@opennextjs/aws/logger.js";
import fs from "node:fs";
import path from "node:path";

import {
  copyStaticAssets,
  detectPrerenderedPages,
  copyPrerenderedPages,
  detectErrorPages,
  copyErrorPages,
} from "./static_asset_processor.js";
import {
  copyServerFunction,
  copyStandaloneServer,
  bundleComputeProxyEntrypoint,
  writeRootEntrypoint,
  clearMiddlewareManifest,
  disableResponseCompression,
  injectIsrCacheHandler,
} from "./compute_generator.js";
import { stripTrailingSlashRedirectsFromCompute } from "../../trailing-slash-redirects.js";
import {
  readBasePath,
  readRequiredServerConfig,
  usesBuiltInImageLoader,
} from "./build_analyzer.js";
import {
  validateStaticAssetSizes,
  validateComputeBundleSize,
} from "./size_validator.js";
import { bundleMiddleware } from "./middleware_bundler.js";
import { generateHostingManifest } from "./manifest_generator.js";

// Wraps a pipeline stage so failures are annotated with the stage name. Errors
// that already carry the rich `[Next.js]` domain prefix are re-thrown unchanged
// to preserve their exact wording; only unannotated errors are annotated.
async function runStage<T>(
  stage: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("[Next.js]")) {
      throw err;
    }
    throw new Error(`[Next.js] ${stage} failed: ${message}`, { cause: err });
  }
}

function reportImageOptimization(appBuildOutputPath: string): void {
  const images = readRequiredServerConfig(appBuildOutputPath)?.images;
  if (!images || images.unoptimized) return;

  // The absent /_next/image route is deliberate, so say so once.
  if (!usesBuiltInImageLoader(images)) {
    const via = images.loaderFile
      ? "images.loaderFile"
      : `loader "${images.loader}"`;
    logger.info(
      `Image optimization disabled: ${via} serves images directly, bypassing Amplify.`,
    );
  }
}

export async function createAmplifyBundle(options: buildHelper.BuildOptions) {
  const computeName = "default";
  const amplifyOutputDir = path.join(options.appPath, ".amplify");

  fs.rmSync(amplifyOutputDir, { recursive: true, force: true });
  fs.mkdirSync(amplifyOutputDir, { recursive: true });

  const assetsSource = path.join(options.outputDir, "assets");
  const staticDest = path.join(amplifyOutputDir, "static");

  await runStage("static assets", () =>
    copyStaticAssets(assetsSource, staticDest),
  );

  const { computeDest, computePackagePath, packagePath } = await runStage(
    "compute",
    async () => {
      const result = copyServerFunction(options, computeName, amplifyOutputDir);
      copyStandaloneServer(options, result.computePackagePath);
      await bundleComputeProxyEntrypoint(result.computePackagePath);
      if (result.packagePath) {
        writeRootEntrypoint(result.computeDest, result.packagePath);
      }
      return result;
    },
  );

  const { errorPages, prerenderedPages } = await runStage(
    "static assets",
    () => {
      const basePath = readBasePath(options.appBuildOutputPath);
      const errorPages = detectErrorPages(options.appBuildOutputPath);
      copyErrorPages(errorPages, staticDest, basePath);
      const prerenderedPages = detectPrerenderedPages(
        options.appBuildOutputPath,
      );
      copyPrerenderedPages(prerenderedPages, staticDest, basePath);
      return { errorPages, prerenderedPages };
    },
  );

  if (prerenderedPages.length > 0) {
    logger.info(
      `Copied ${prerenderedPages.length} prerendered page(s) to static directory`,
    );
  } else {
    logger.info("No fully static prerendered pages detected");
  }

  await runStage("size validation", () => {
    validateStaticAssetSizes(staticDest);
    validateComputeBundleSize(computeDest);
  });

  await runStage("compute", async () => {
    clearMiddlewareManifest(computePackagePath);
    await stripTrailingSlashRedirectsFromCompute(computePackagePath);
    disableResponseCompression(computePackagePath, options.nextVersion);
    injectIsrCacheHandler(
      computePackagePath,
      options.appBuildOutputPath,
      options.nextVersion,
      computeDest,
    );
  });

  const hasMiddleware = await runStage("middleware", () =>
    bundleMiddleware(options, amplifyOutputDir),
  );

  await runStage("manifest generation", () => {
    const manifest = generateHostingManifest(
      options,
      computeName,
      errorPages,
      hasMiddleware,
      prerenderedPages,
      packagePath,
    );
    validateHostingManifest(manifest);
    fs.writeFileSync(
      path.join(amplifyOutputDir, "deployment-manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
    logger.info("Generated deployment-manifest.json");
    reportImageOptimization(options.appBuildOutputPath);

    const staticAssetsDir = path.join(amplifyOutputDir, manifest.staticAssets);
    if (!fs.existsSync(staticAssetsDir)) {
      throw new Error(
        `[Next.js] Static asset validation failed: directory "${staticAssetsDir}" declared in manifest does not exist in output. Ensure static assets were copied correctly.`,
      );
    }

    // Assert every managed compute entrypoint declared in the manifest actually
    // exists on disk, along with <directory>/index.js, which is what the compute
    // runtime starts (it does not read the manifest entrypoint). Without this, a
    // layout mismatch (e.g. the monorepo nesting bug) produces a manifest that
    // validates and deploys "SUCCEEDED" but whose handler cannot load.
    for (const [name, compute] of Object.entries(manifest.compute)) {
      if (!("directory" in compute && "entrypoint" in compute)) continue;
      for (const entrypoint of new Set([compute.entrypoint, "index.js"])) {
        const entrypointPath = path.join(
          amplifyOutputDir,
          compute.directory,
          entrypoint,
        );
        if (!fs.existsSync(entrypointPath)) {
          throw new Error(
            `[Next.js] Compute validation failed: entrypoint "${entrypoint}" for compute "${name}" ` +
              `does not exist at "${entrypointPath}". The compute runtime starts <directory>/index.js, ` +
              `and the manifest directory/entrypoint must match the actual compute bundle layout, ` +
              `otherwise the deploy reports success but the handler fails to load.`,
          );
        }
      }
    }

    assertValidFilepaths(
      validateFilepaths(amplifyOutputDir, manifest),
      "[Next.js]",
      amplifyOutputDir,
    );
  });

  logger.info(`Output directory ready at ${amplifyOutputDir}`);
}
