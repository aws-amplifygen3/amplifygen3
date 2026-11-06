import type { AstroBuildOutput } from "../types/astro_types.js";

/**
 * True when the deployment ships no server.
 *
 * `staticOutput` is authoritative whenever set, which the integration path always
 * does; `buildMode` is a fallback for callers that describe the dist layout alone.
 * The two must not be OR-ed: an `output: "server"` app whose pages are all
 * prerendered but which still needs a server (middleware, a custom image endpoint)
 * arrives as `buildMode: "static"` with `staticOutput: false`, and treating the
 * layout flag as proof dropped its compute and middleware from the manifest.
 *
 * Shared module because three stages must agree — the manifest declares the compute,
 * the generator decides whether to bundle a real server or a stub, and any
 * divergence ships a manifest pointing at a compute that cannot serve it.
 */
export function isStaticBuildOutput(buildOutput: AstroBuildOutput): boolean {
  if (buildOutput.staticOutput !== undefined) return buildOutput.staticOutput;
  return buildOutput.buildMode === "static";
}
