import path from "node:path";

import { isSameOrInside, resolveRealPath } from "../output-safety.js";
import { listStaticShadowingPrefixes } from "../routes/static-with-api.js";
import type { NormalizedServer } from "../types.js";

/**
 * A customer configuration mistake that must be reported before any build or
 * packaging step runs. Every message names the fix, not just the rejection.
 */
export class AmplifyBuildConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmplifyBuildConfigError";
  }
}

const ARTIFACT_DIRECTORY_HINT =
  "point deploy.output_directory at a dedicated artifact directory such as .amplify";

// "" is the platform's no-static-assets sentinel, the same predicate
// `resolveStaticAssets` and `buildStaticWithApiRoutes` test. A deployment with
// no static tree has nothing to shadow and nothing to overlap.
function declaresStaticAssets(
  staticDirectory: string | undefined,
): staticDirectory is string {
  return staticDirectory !== undefined && staticDirectory.trim().length > 0;
}

/**
 * Rejects a server whose declared route prefixes place it ahead of every static
 * asset.
 *
 * `normalizeServers` defaults an omitted `routes` to `["/"]`, so a customer who
 * simply does not mention routes silently claims every path. The packaging
 * library is deliberately permissive about this - it will happily package a
 * `/`-prefixed server beside static assets - so the rejection belongs here, at
 * the customer configuration boundary.
 */
export function assertStaticNotShadowed(
  server: NormalizedServer,
  declaredStaticDirectory: string,
): void {
  if (!declaresStaticAssets(declaredStaticDirectory)) {
    return;
  }

  const shadowing = listStaticShadowingPrefixes(server).find(
    (prefix) => prefix.shadowsEntireStaticTree,
  );

  if (!shadowing) {
    return;
  }

  throw new AmplifyBuildConfigError(
    `Server "${server.computeName}" declares route prefix "${shadowing.declaredPrefix}", which matches every request path and shadows every asset in static directory "${declaredStaticDirectory}". ` +
      "Route matching is first-match-wins and the static catch-all is appended after the server's prefixes, so no static file would ever be served. " +
      `Declare explicit routes for server "${server.computeName}" that do not include "/" - for example "routes": ["/api"] - so the server owns only its own paths.`,
  );
}

// Both overlap directions are rejected, but they fail differently and must not
// be described as sharing a cause.
//
// Static equal to or inside output: `packageServer` resolves the static plan
// while the directory still exists, then its `rmSync(outputDir)` removes the
// static source along with the old
// artifact, so the later `copyStaticAssets` fails opaquely mid-copy with its
// source already gone.
//
// Output inside static: `rmSync` does NOT reach up and delete the enclosing
// static directory - it removes only its own target subtree, which was checked
// empirically. The hazard is instead that the staging directory
// `mkdtempSync(`${outputDir}.staging-`)` is created as a SIBLING of outputDir
// and therefore lands INSIDE the static source, so copying that source into
// staging copies the staging directory into itself and nests a duplicate
// subtree in the artifact.
function describeOverlap(
  staticPath: string,
  outputPath: string,
): string | undefined {
  if (staticPath === outputPath) {
    return "is the build output directory itself, so recreating the output would delete the static source before it is copied";
  }
  if (isSameOrInside(outputPath, staticPath)) {
    return "is inside the build output directory, so recreating the output would delete the static source before it is copied";
  }
  if (isSameOrInside(staticPath, outputPath)) {
    return "contains the build output directory, so the staging directory created beside the output would land inside the static source and be copied into itself";
  }
  return undefined;
}

/**
 * Rejects an overlap in either direction between the static source directory
 * and the build output directory.
 */
export function assertStaticOutsideOutput(
  projectRoot: string,
  staticDirectory: string,
  outputDirectory: string,
): void {
  if (!declaresStaticAssets(staticDirectory)) {
    return;
  }

  const root = resolveRealPath(projectRoot);
  const staticPath = resolveRealPath(path.resolve(root, staticDirectory));
  const outputPath = resolveRealPath(path.resolve(root, outputDirectory));

  const overlapReason = describeOverlap(staticPath, outputPath);
  if (!overlapReason) {
    return;
  }

  throw new AmplifyBuildConfigError(
    `Static directory "${staticDirectory}" resolves to ${staticPath}, which ${overlapReason} ${outputPath}. ` +
      "The build output directory is recreated from scratch on every package, and its staging directory is created beside it, so neither may share a tree with the static source. " +
      `Point static_directory at a directory that is not the build artifact root, or ${ARTIFACT_DIRECTORY_HINT}.`,
  );
}

export interface OutputDirectorySafetyOptions {
  readonly projectRoot: string;
  readonly outputDirectory: string;
  // Plural: at the point this guard runs the server map may still legally hold
  // more than one server, because the one-server rejection happens later
  // inside `classifyWorkload`. Checking
  // only the first entry would let an output directory containing the SECOND
  // server's entrypoint pass and reach the deletion.
  readonly entrypoints: readonly string[];
  readonly staticDirectory?: string;
}

/**
 * Rejects an output directory whose deletion would destroy customer source.
 *
 * This is the highest-severity guard in the build path and it must run before
 * anything is deleted: `packageServer` executes
 * `rmSync(outputDir, { recursive: true, force: true })` with no safety check
 * of its own. A customer
 * who writes `"output_directory": "."` would have their entire project
 * directory deleted, and `"output_directory": "src"` would delete their source.
 */
export function assertOutputDirectorySafe(
  options: OutputDirectorySafetyOptions,
): void {
  const { outputDirectory, entrypoints, staticDirectory } = options;

  const root = resolveRealPath(options.projectRoot);
  const outputPath = resolveRealPath(path.resolve(root, outputDirectory));

  if (outputPath === root) {
    throw new AmplifyBuildConfigError(
      `Output directory "${outputDirectory}" resolves to the project root ${outputPath}, which is deleted and recreated on every package: this would remove the entire project. ` +
        `Set deploy.output_directory to a subdirectory - ${ARTIFACT_DIRECTORY_HINT}.`,
    );
  }

  if (isSameOrInside(outputPath, root)) {
    throw new AmplifyBuildConfigError(
      `Output directory "${outputDirectory}" resolves to ${outputPath}, which contains the project root ${root} and is deleted and recreated on every package: this would remove the project and everything beside it. ` +
        `Set deploy.output_directory to a directory inside the project - ${ARTIFACT_DIRECTORY_HINT}.`,
    );
  }

  if (!isSameOrInside(root, outputPath)) {
    throw new AmplifyBuildConfigError(
      `Output directory "${outputDirectory}" resolves to ${outputPath}, outside the project root ${root}, and is deleted and recreated on every package. ` +
        `Set deploy.output_directory to a directory inside the project - ${ARTIFACT_DIRECTORY_HINT}.`,
    );
  }

  // Separately fatal in an interesting way: the entrypoint would be deleted
  // moments before `emitCompute` looks for it, turning a configuration
  // mistake into a confusing "server entry was not found" report.
  for (const entrypoint of entrypoints) {
    const entrypointPath = resolveRealPath(path.resolve(root, entrypoint));
    if (isSameOrInside(outputPath, entrypointPath)) {
      throw new AmplifyBuildConfigError(
        `Output directory "${outputDirectory}" resolves to ${outputPath}, which contains server entrypoint "${entrypoint}" at ${entrypointPath}. ` +
          "The output directory is deleted before the server entry is read, so the entrypoint would be removed and then reported as missing. " +
          `Move the entrypoint out of the output directory, or ${ARTIFACT_DIRECTORY_HINT}.`,
      );
    }
  }

  if (declaresStaticAssets(staticDirectory)) {
    const staticPath = resolveRealPath(path.resolve(root, staticDirectory));
    if (isSameOrInside(outputPath, staticPath)) {
      throw new AmplifyBuildConfigError(
        `Output directory "${outputDirectory}" resolves to ${outputPath}, which contains static directory "${staticDirectory}" at ${staticPath}. ` +
          "The output directory is deleted before static assets are copied, so the static source would be removed before it is read. " +
          `Point static_directory outside the output directory, or ${ARTIFACT_DIRECTORY_HINT}.`,
      );
    }
  }
}

/** Extensions Node.js loads as TypeScript. `@vercel/nft` parses none of them. */
const TYPESCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
]);

/**
 * Rejects a TypeScript entrypoint while dependency tracing is on.
 *
 * nft parses JavaScript only. A file it cannot parse is still packaged, but
 * its imports are not followed, so every module that file loads is missing
 * from the artifact. nft reports that as a warning about unresolved
 * references, `traceIncludeSet` relays it under a note about runtime-built
 * paths, and the build exits 0: the deploy succeeds and the compute fails at
 * cold start. Rejecting here, before the customer's build runs, names the fix
 * instead.
 *
 * Only the entrypoint's extension is judged: it is the one file whose language
 * is known before the project build runs, and a compiled server leaves a
 * JavaScript file to point at. Skipped under `--no-trace` (`trace === false`):
 * the whole project is copied then, so nothing is missing, and whether the
 * runtime loads TypeScript is the project's own concern.
 */
export function assertEntrypointTraceable(
  server: NormalizedServer,
  trace: boolean | undefined,
): void {
  if (trace === false) {
    return;
  }

  const extension = path.extname(server.entrypoint).toLowerCase();
  if (!TYPESCRIPT_EXTENSIONS.has(extension)) {
    return;
  }

  throw new AmplifyBuildConfigError(
    `Server "${server.computeName}" declares entrypoint "${server.entrypoint}", which is TypeScript. ` +
      "Dependency tracing follows imports in JavaScript only, so the modules a TypeScript file imports would be missing from the artifact. " +
      'Point the entrypoint at the JavaScript file your build produces (for example "dist/server.js"), or pass --no-trace to package the whole project.',
  );
}
