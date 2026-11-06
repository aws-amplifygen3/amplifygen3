import type { Nitro } from "nitropack";
import { NitroBuildInfoExtractor } from "./nitro-build-info-extractor.js";
import { ManifestGenerator } from "./manifest-generator.js";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import {
  validateFilepaths,
  assertValidFilepaths,
} from "./filepath-validator.js";
import {
  validateComputeBundleSize,
  validateStaticAssetSizes,
} from "./size-validator.js";
import fsp from "node:fs/promises";
import path from "node:path";

const LOG_PREFIX = "[nuxt]";

export async function handleCompiled(nitro: Nitro): Promise<void> {
  const amplifyDir = nitro.options.output.dir;
  const serverDir = nitro.options.output.serverDir;
  const publicDir = nitro.options.output.publicDir;

  const extractor = new NitroBuildInfoExtractor(nitro);
  const buildInfo = await extractor.extract();

  // Rename index.mjs → index.js for Amplify compute compatibility (after
  // extraction): the compute bootstrap resolves the server entry as CommonJS.
  const mjsPath = path.join(serverDir, "index.mjs");
  const jsPath = path.join(serverDir, "index.js");
  try {
    await fsp.rename(mjsPath, jsPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  // Validate sizes before generating the manifest: an oversized bundle cannot be
  // deployed, so failing here reports the real problem rather than letting the
  // build succeed and the deploy fail later with a less obvious cause.
  validateStaticAssetSizes(publicDir);
  validateComputeBundleSize(serverDir);

  const manifestGen = new ManifestGenerator(buildInfo);
  const manifest = manifestGen.generate();
  validateHostingManifest(manifest);

  const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  assertValidFilepaths(
    validateFilepaths(amplifyDir, manifest),
    LOG_PREFIX,
    amplifyDir,
  );

  log(`Build complete. Bundle created at ${amplifyDir}`);
}

function log(message: string): void {
  console.log(`${LOG_PREFIX} ${message}`);
}
