import path from "node:path";
import type { Adapter, Builder } from "@sveltejs/kit";
import type { AmplifySvelteKitAdapterOptions } from "./types.js";
import { runAdaptPipeline } from "./adapter/adapt_pipeline.js";

export { build } from "./build.js";
export type { AmplifySvelteKitAdapterOptions } from "./types.js";

const COMPUTE_NAME_PATTERN = /^[a-z0-9-]+$/;
const COMPUTE_NAME_MAX_LENGTH = 64;

function validateComputeName(computeName: string): void {
  if (
    computeName.length < 1 ||
    computeName.length > COMPUTE_NAME_MAX_LENGTH ||
    !COMPUTE_NAME_PATTERN.test(computeName)
  ) {
    throw new Error(
      `[sveltekit] Invalid computeName "${computeName}": must be 1-${COMPUTE_NAME_MAX_LENGTH} characters matching [a-z0-9-]`,
    );
  }
}

export default function amplifySvelteKitAdapter(
  options?: AmplifySvelteKitAdapterOptions,
): Adapter {
  const computeName = options?.computeName ?? "default";
  const outputDir = options?.outputDir ?? ".amplify";

  validateComputeName(computeName);

  return {
    name: "amplify-sveltekit-adapter",
    async adapt(builder: Builder) {
      const resolvedOutputDir = path.resolve(outputDir);
      await runAdaptPipeline({
        builder,
        outputDir: resolvedOutputDir,
        computeName,
      });
    },
  };
}
