import * as path from "path";
import { writeFileSync } from "node:fs";
import type { Builder } from "@sveltejs/kit";
import { kitConfig } from "./kit_config.js";
import {
  validateFilepaths,
  scanSourceForExternalSymlinks,
  assertValidFilepaths,
} from "../filepath-validator.js";
import { StaticAssetProcessor } from "./static_asset_processor.js";
import { ComputeBundler } from "./compute_bundler.js";
import { ManifestGenerator } from "./manifest_generator.js";

export interface AdaptPipelineOptions {
  builder: Builder;
  outputDir: string;
  computeName: string;
}

export async function runAdaptPipeline(
  options: AdaptPipelineOptions,
): Promise<void> {
  const { builder, outputDir, computeName } = options;

  const appRoot = path.resolve(".");

  builder.rimraf(outputDir);
  builder.mkdirp(outputDir);

  const staticDir = path.join(outputDir, "static");
  const tmp = builder.getBuildDirectory("amplify-adapter");

  // Scan source directories for escaping symlinks before copying. SvelteKit's
  // builder.writeClient/writePrerendered copy with fs.copyFileSync, which
  // dereferences symlinks — a source symlink pointing outside the project
  // would be silently followed and its target's contents written into the
  // bundle, leaving no symlink for the output scan to catch. Detect it at the
  // source, before the copy happens.
  builder.log.minor("Validating source filepaths");
  const assetsDir = kitConfig(builder).files.assets;
  assertValidFilepaths(
    scanSourceForExternalSymlinks(appRoot, [path.resolve(appRoot, assetsDir)]),
    "[sveltekit]",
    outputDir,
  );

  let publicAssetPaths: string[] = [];
  try {
    builder.log.minor("Processing static assets");
    const staticProcessor = new StaticAssetProcessor(outputDir, staticDir);
    await staticProcessor.writeAssets(builder);
    await staticProcessor.validateSizes();
    publicAssetPaths = staticProcessor.getPublicAssetPaths();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`[sveltekit] Static processing failed: ${message}`);
  }

  try {
    builder.log.minor("Bundling compute function");
    const computeBundler = new ComputeBundler(outputDir, computeName);
    await computeBundler.bundle(builder, tmp);
    await computeBundler.validateSize();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`[sveltekit] Compute bundling failed: ${message}`);
  }

  let manifest;
  try {
    builder.log.minor("Generating deployment manifest");
    const manifestGenerator = new ManifestGenerator(computeName);
    manifest = manifestGenerator.generate(builder, publicAssetPaths);
    writeFileSync(
      path.join(outputDir, "deployment-manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`[sveltekit] Manifest generation failed: ${message}`);
  }

  builder.log.minor("Validating output filepaths");
  assertValidFilepaths(
    validateFilepaths(outputDir, manifest),
    "[sveltekit]",
    outputDir,
  );
}
