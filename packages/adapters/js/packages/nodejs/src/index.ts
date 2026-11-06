import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  HostingManifest,
  RouteConfiguration,
} from "@aws-amplifygen3/deployment-manifest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";

import type { FrameworkBuildOutput } from "./classify.js";
import {
  buildContributionRoutes,
  contributeServer,
  resolveContribution,
  type ContributableKind,
} from "./contribute.js";
import type { TraceSelection } from "./dependency-trace.js";
import { assertOutputNotDestructive } from "./output-safety.js";
import { buildStaticWithApiRoutes } from "./routes/static-with-api.js";
import {
  copyStaticAssets,
  realpathOrResolve,
  resolveStaticAssets,
  StaticAssetsError,
} from "./static-assets.js";
import type { NormalizedServer, ServersConfig } from "./types.js";

export { contributeServer } from "./contribute.js";
export type {
  ContributableKind,
  ContributeServerOptions,
  ServerContribution,
} from "./contribute.js";

export const ADAPTER_NAME = "nodejs";

const MANIFEST_VERSION = 1;
const MANIFEST_FILENAME = "deployment-manifest.json";

const ARTIFACT_STATIC_DIRNAME = "static";

export interface PackageServerOptions {
  readonly projectRoot: string;
  /** Artifact root. Owned exclusively by this call and recreated from scratch. */
  readonly outputDir: string;
  readonly servers?: ServersConfig;
  readonly framework?: FrameworkBuildOutput | null;
  /** Static output directory relative to `projectRoot`; required for static-with-api. */
  readonly staticAssetsDir?: string;
  /**
   * When `false`, packages the whole project instead of the traced dependency
   * closure. Escape hatch for a project whose real dependencies a static trace
   * cannot see. Defaults to `true` (trace and prune). Ignored when `include` is
   * supplied.
   */
  readonly trace?: boolean;
  /**
   * A precomputed trace selection to use as-is (see
   * `EmitComputeOptions.include`). When omitted, it is derived from `trace`. The
   * build orchestrator supplies this so its symlink pre-flight and the copy share
   * one trace.
   */
  readonly include?: TraceSelection | null;
}

export type PackagedClassification = ContributableKind;

export interface PackageResult {
  readonly outputDir: string;
  readonly classification: PackagedClassification;
  readonly computeNames: readonly string[];
}

interface PackagePlan {
  readonly classification: PackagedClassification;
  readonly server: NormalizedServer;
  readonly routes: RouteConfiguration[];
  readonly staticAssets: string;
  readonly staticSource: string | null;
}

function assertNever(kind: never): never {
  throw new Error(`Unhandled workload classification: ${JSON.stringify(kind)}`);
}

function hasStaticOrigin(options: PackageServerOptions): boolean {
  return (options.staticAssetsDir ?? "").trim().length > 0;
}

function planStaticWithApi(
  options: PackageServerOptions,
  server: NormalizedServer,
): PackagePlan {
  if (options.staticAssetsDir === undefined) {
    throw new StaticAssetsError(
      `Server "${server.computeName}" fronts a static site, but no static assets directory was provided. ` +
        "Supply the static output directory so the deployment manifest can reference it.",
    );
  }

  const resolved = resolveStaticAssets(
    options.projectRoot,
    options.staticAssetsDir,
  );

  return {
    classification: "static-with-api",
    server,
    routes: buildStaticWithApiRoutes(server, ARTIFACT_STATIC_DIRNAME),
    staticAssets: ARTIFACT_STATIC_DIRNAME,
    staticSource: resolved.absolute,
  };
}

/**
 * Decides the entire package before the filesystem is touched, so a
 * configuration error never destroys a previous artifact and never leaves a
 * partially written one.
 *
 * The workload is resolved through the same seam `contributeServer` uses, so an
 * unsupported combination fails identically from either entry point. Only the
 * manifest's own concerns — the static asset directory and the catch-all route
 * that backs it — are decided here.
 */
function planPackage(options: PackageServerOptions): PackagePlan {
  const resolved = resolveContribution({
    ...options,
    hasStaticOrigin: hasStaticOrigin(options),
  });

  switch (resolved.kind) {
    case "standalone-server":
      return {
        classification: "standalone-server",
        server: resolved.server,
        routes: buildContributionRoutes(resolved),
        staticAssets: "",
        staticSource: null,
      };
    case "static-with-api":
      return planStaticWithApi(options, resolved.server);
    default:
      return assertNever(resolved.kind);
  }
}

/**
 * Fills the staging directory and returns the manifest describing it.
 *
 * The compute artifact comes from `contributeServer`, which is also what a
 * framework adapter calls, so the standalone artifact and a contributed one can
 * never disagree about compute layout or route shape. Authoring the manifest is
 * the responsibility this path adds on top.
 */
async function populateArtifact(
  options: PackageServerOptions,
  plan: PackagePlan,
  artifactRoot: string,
): Promise<HostingManifest> {
  const contribution = await contributeServer({
    projectRoot: options.projectRoot,
    outputDir: artifactRoot,
    servers: options.servers,
    framework: options.framework,
    hasStaticOrigin: hasStaticOrigin(options),
    trace: options.trace,
    ...(options.include === undefined ? {} : { include: options.include }),
  });

  if (plan.staticSource !== null) {
    await copyStaticAssets(
      plan.staticSource,
      path.join(artifactRoot, plan.staticAssets),
      await realpath(options.projectRoot),
      await realpathOrResolve(options.outputDir),
    );
  }

  return {
    version: MANIFEST_VERSION,
    routes: plan.routes,
    compute: contribution.compute,
    staticAssets: plan.staticAssets,
  };
}

/**
 * Packages a Node server project into a complete `.amplify` artifact.
 *
 * The artifact is assembled in a sibling staging directory and published with a
 * single `rename` only after the manifest validates, so no failure — emission,
 * static copy, or validation — can leave behind a tree that looks deployable.
 * Any earlier artifact is removed rather than merged with: this call is the sole
 * producer of `outputDir` and the sole author of its manifest.
 *
 * A caller that owns its own artifact directory and manifest must use
 * `contributeServer` instead.
 */
export async function packageServer(
  options: PackageServerOptions,
): Promise<PackageResult> {
  const plan = planPackage(options);
  const { outputDir } = options;

  // `force: true` below suppresses the one error that would otherwise stop a
  // wrong path from being deleted. One entrypoint is the complete set here:
  // planning has already rejected every multi-server workload.
  assertOutputNotDestructive({
    projectRoot: options.projectRoot,
    outputDir,
    entrypoints: [plan.server.entrypoint],
    staticAssetsDir: options.staticAssetsDir,
  });

  mkdirSync(path.dirname(outputDir), { recursive: true });
  rmSync(outputDir, { recursive: true, force: true });

  const staging = mkdtempSync(`${outputDir}.staging-`);
  try {
    const manifest = await populateArtifact(options, plan, staging);
    validateHostingManifest(manifest);

    await writeFile(
      path.join(staging, MANIFEST_FILENAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
    await rename(staging, outputDir);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }

  return {
    outputDir,
    classification: plan.classification,
    computeNames: [plan.server.computeName],
  };
}
