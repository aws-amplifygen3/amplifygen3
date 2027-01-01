import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type {
  HostingManifest,
  RouteConfiguration,
} from "@aws-amplifygen3/deployment-manifest";
import {
  DEFAULT_CACHE_CONTROL,
  IMMUTABLE_CACHE_CONTROL,
  cacheControlForPublicKey,
  fileRouteSource,
  htmlCleanUrlRoutes,
  htmlSupportSources,
  indexDirectoryPolicyRoutes,
  missingTargetUri,
  planRoutes,
  spaCatchAllSource,
  unmatchedCacheControlRules,
  type AppType,
  type HeaderRule,
  type HtmlRouteContext,
} from "./routes.js";

/** A compute route for a `routes: ["/"]` declaration (adapter-nodejs shape). */
const ROOT_COMPUTE_SOURCE = "^/.*$";
const PENDING_MANIFEST = "deployment-manifest.pending.json";
/**
 * The cross-process emit lock's directory inside `.amplify`: the one entry the
 * emit's wipe must preserve, because deleting it would hand the lock to a
 * concurrent writer mid-emit.
 */
export const EMIT_LOCK = ".emit-lock";

/** Static assets a server-side build emitted (`build.ssrEmitAssets`). */
export interface ServerEmittedAssets {
  /**
   * Project-root-relative POSIX path of the server build's output directory.
   * Relative, so a project moved or copied to another working directory still
   * resolves its own outputs, never the original checkout's.
   */
  dir: string;
  /** Output-relative POSIX paths of the emitted assets. */
  files: string[];
  /** Subset of `files` whose names are content-hashed. */
  immutable: string[];
  /**
   * Normalized public base of the build that emitted these assets. A
   * renderer may build under its own `base`. One deployment serves each file
   * at its public path (base segments plus the output-relative name), so
   * copying, conflict detection, ownership and retirement all key on it.
   */
  base: string;
}

/** The static-root-relative public path of one emitted file. */
export function publicAssetPath(
  output: ServerEmittedAssets,
  file: string,
): string {
  const segments = output.base.split("/").filter(Boolean);
  return [...segments, ...file.split("/")].join("/");
}

export interface EmitInput {
  /** App root, where `.amplify/` is written. */
  root: string;
  /** Absolute path of Vite's build output directory. */
  outDir: string;
  /** Normalized base (leading and trailing slash). */
  base: string;
  relativeBase?: boolean;
  assetsDir: string;
  appType: AppType;
  immutable: Set<string>;
  /** Absolute `publicDir`, for telling user files from built templates. */
  publicDir?: string | null;
  headerRules?: HeaderRule[];
  /**
   * Whether every file the deployment will ever serve is present. False
   * while a declared server whose emitted assets are not known yet could
   * still add files. Gates the unmatched-rule diagnostics.
   */
  completeInventory?: boolean;
  /** Extra outDir-relative files to leave out of the deployment. */
  excludeFiles?: string[];
  /** Client html emitted as explicit URL assets (never page templates). */
  urlAssetHtml?: Set<string>;
  /** Assets server-side builds emitted (one entry per output), merged in. */
  serverAssets?: ServerAssetClaim[] | null;
  /** Shared files' last agreed content hashes (see ServerAssetsState). */
  agreedServerAssets?: Record<string, { hash: string; at: number }>;
  /** The state revision this reconcile commits as. */
  revision?: number;
  /**
   * Composition hook for a caller that adds compute to the deployment (an API
   * server fronting this static site, or a page server). Runs first, against
   * the staging directory that publishes as `.amplify/`, before the static
   * copy and the manifest, so the hook can write `compute/<name>/` artifacts
   * into it. Prefix routes are evaluated before the static plan. A root route
   * (a page server) is evaluated after it, so assets keep their static
   * handling.
   */
  contribute?: (amplifyDir: string) => Promise<ManifestContribution>;
  /** The declared server owns every page (`routes: ["/"]`). */
  rootCompute?: boolean;
  /**
   * The server is not packageable yet: its entrypoint does not exist, or a
   * static local import of it resolves to nothing (a later server-side build
   * writes the missing file). Copy the static half and persist the plan, but
   * withhold `deployment-manifest.json` so an incomplete tree cannot deploy.
   * `completeServerPackaging` finishes the deployment.
   */
  deferCompute?: boolean;
}

export interface ManifestContribution {
  routes?: RouteConfiguration[];
  compute?: HostingManifest["compute"];
}

export interface EmitResult {
  amplifyDir: string;
  fileCount: number;
  routeCount: number;
  warnings: string[];
  /** True when the manifest was withheld pending the server build. */
  pendingServer: boolean;
  /** Server-emitted files this emit copied in (server-owned on disk). */
  deployedServerAssets: string[];
  /** Shared files' agreed content hashes after this reconcile. */
  agreedServerAssets: Record<string, { hash: string; at: number }>;
  /**
   * Every file the client build emitted, as public (static-root-relative)
   * POSIX paths. Later server refreshes enforce client precedence from this
   * recorded inventory: server packaging never writes, owns, holds or retires
   * a URL in this list.
   */
  clientFiles: string[];
}

export async function emitAmplifyOutput(input: EmitInput): Promise<EmitResult> {
  const amplifyDir = path.join(input.root, ".amplify");
  // Before the wipe: an outDir inside `.amplify/` would be destroyed by it,
  // and an outDir containing `.amplify/` would copy the output into itself.
  if (overlaps(amplifyDir, input.outDir)) {
    throw new Error(
      `build.outDir (${input.outDir}) overlaps ${amplifyDir}, which the Amplify plugin erases and rewrites on every build. Keep build.outDir outside .amplify`,
    );
  }
  const excluded = new Set(
    [".vite", ...(input.excludeFiles ?? [])].map((relative) =>
      path.resolve(input.outDir, relative),
    ),
  );
  const includeInCopy = (source: string): boolean => {
    const resolved = path.resolve(source);
    for (const skip of excluded) {
      if (resolved === skip || resolved.startsWith(skip + path.sep)) {
        return false;
      }
    }
    return true;
  };
  // The client's own inventory, read from the build output before anything
  // is judged or wiped. Conflict decisions must already know which URLs the
  // client owns, or a first build is rejected for a renderer-side dispute on
  // a URL the client serves. Every later reconcile consults the recorded
  // copy to keep client files out of server hands, whatever the ownership
  // bookkeeping says.
  const clientBaseSegments = input.base.split("/").filter(Boolean);
  const clientFiles = fs.existsSync(input.outDir)
    ? (await walk(input.outDir))
        .filter((file) =>
          includeInCopy(path.join(input.outDir, ...file.split("/"))),
        )
        // Public paths (static-root-relative): the space every shared-asset
        // decision keys on, so bases never alias each other.
        .map((file) => [...clientBaseSegments, file].join("/"))
    : [];
  const clientOwned = new Set(clientFiles);
  // The client emit is the merge point of every producer's outputs. A
  // genuinely inconsistent release fails here, before the previous deployment
  // is touched, and an in-flight synchronized move resolves to its current
  // value as a refresh would.
  const flatServerAssets = (input.serverAssets ?? []).flatMap(
    (claim) => claim.outputs,
  );
  const conflicts = input.serverAssets
    ? assertNoServerAssetConflicts(input.root, input.serverAssets, {
        destDir: path.join(input.root, ".amplify", "static"),
        callerOwned: new Set<string>(),
        allOwned: new Set<string>(),
        clientOwned,
        agreed: input.agreedServerAssets ?? {},
        revision: input.revision ?? 0,
      })
    : {
        warnings: [],
        agreed: {},
        winners: new Map<string, string>(),
        heldBytes: new Map<string, Buffer>(),
      };
  // The entire next artifact (compute contribution, static copy, merged
  // server assets and the manifest) is assembled and validated in a staging
  // directory first. Any failure on the way (a server syntax error, a
  // dangling symlink in the client output, a reconcile error) leaves the
  // last complete artifact as it was. The staging directory is removed on
  // every exit.
  const stageDir = await createStageDir(amplifyDir);
  try {
    return await assembleAndCommit(input, amplifyDir, stageDir, {
      includeInCopy,
      clientFiles,
      clientOwned,
      flatServerAssets,
      conflicts,
    });
  } finally {
    await fs.promises.rm(stageDir, { recursive: true, force: true });
  }
}

async function assembleAndCommit(
  input: EmitInput,
  amplifyDir: string,
  stageDir: string,
  prepared: {
    includeInCopy: (source: string) => boolean;
    clientFiles: string[];
    clientOwned: Set<string>;
    flatServerAssets: ServerEmittedAssets[];
    conflicts: {
      warnings: string[];
      agreed: Record<string, { hash: string; at: number }>;
      winners: Map<string, string>;
      heldBytes: Map<string, Buffer>;
    };
  },
): Promise<EmitResult> {
  const { includeInCopy, clientFiles, clientOwned, flatServerAssets } =
    prepared;
  const conflicts = prepared.conflicts;
  const clientBaseSegments = input.base.split("/").filter(Boolean);
  let contribution: ManifestContribution = {};
  if (input.contribute && !input.deferCompute) {
    contribution = await input.contribute(stageDir);
  }

  const destDir = staticBaseDir(stageDir, input.base);
  await fs.promises.mkdir(destDir, { recursive: true });

  await fs.promises.cp(input.outDir, destDir, {
    recursive: true,
    dereference: true,
    filter: includeInCopy,
  });

  const immutable = new Set(input.immutable);
  let deployedServerAssets: string[] = [];
  const addedServerRoutes: RouteConfiguration[] = [];
  // Client URL-asset html plus any server-emitted html asset under the
  // client's base: both are deployed resources the plan must route, never
  // page templates (the server collector only keeps html with explicit
  // import evidence).
  const urlAssetHtml = new Set(input.urlAssetHtml ?? []);
  const assetWarnings: string[] = [];
  if (flatServerAssets.length > 0) {
    // The tree is fresh: anything already present came from the client copy
    // above and keeps precedence, and nothing is server-owned yet.
    const {
      owned,
      immutable: serverImmutable,
      missing,
    } = await copyServerAssets(
      input.root,
      flatServerAssets,
      path.join(stageDir, "static"),
      {
        callerOwned: new Set(),
        clientOwned,
        winners: conflicts.winners,
        heldBytes: conflicts.heldBytes,
      },
    );
    deployedServerAssets = owned;
    const prefix = clientBaseSegments.join("/");
    for (const key of owned) {
      const underClientBase =
        prefix === "" ? true : key.startsWith(prefix + "/");
      if (underClientBase) {
        // Inside the client's base the static plan routes the file, which
        // only needs the immutable mark under its plan-relative name.
        const relative = prefix === "" ? key : key.slice(prefix.length + 1);
        if (serverImmutable.has(key)) immutable.add(relative);
        if (relative.endsWith(".html")) urlAssetHtml.add(relative);
        continue;
      }
      // A producer under its own base lives outside the client plan: an
      // exact route serves it at the public path its build generated, with
      // its cacheControl rules anchored at the client's base like every
      // other file's, so a policy never depends on which build deployed it.
      addedServerRoutes.push({
        source: fileRouteSource("/", key),
        target: {
          kind: "static",
          cacheControl: cacheControlForPublicKey(
            input.headerRules ?? [],
            input.base,
            key,
            serverImmutable.has(key)
              ? IMMUTABLE_CACHE_CONTROL
              : DEFAULT_CACHE_CONTROL,
          ),
        },
      });
    }
    assetWarnings.push(...missingAssetWarnings(missing), ...conflicts.warnings);
  }

  const files = await walk(destDir);
  const plan = planRoutes({
    files,
    immutable,
    publicDirFiles: publicDirHtml(destDir, files, input.publicDir ?? null),
    urlAssetHtml,
    assetsDir: input.assetsDir,
    base: input.base,
    relativeBase: input.relativeBase,
    appType: input.appType,
    computeOwnsPages: input.rootCompute,
    headerRules: input.headerRules,
  });
  const warnings = [...assetWarnings, ...plan.warnings];

  if (input.deferCompute) {
    await writePending(stageDir, {
      routes: [...addedServerRoutes, ...plan.routes],
      headersRoutes: plan.headersRoutes,
      rootCompute: input.rootCompute ?? false,
    });
    await commitStagedArtifact(amplifyDir, stageDir);
    return {
      amplifyDir,
      fileCount: files.length,
      routeCount: plan.routes.length,
      warnings,
      pendingServer: true,
      deployedServerAssets,
      agreedServerAssets: conflicts.agreed,
      clientFiles,
    };
  }

  if (input.completeInventory ?? true) {
    // Judged over the whole static tree's public paths, files deployed under
    // another producer's base included, so the diagnostics use the same
    // interpretation as the headers and cacheControl matching.
    warnings.push(
      ...unmatchedRuleWarnings(
        input.headerRules ?? [],
        input.base,
        await walk(path.join(stageDir, "static")),
      ),
    );
  }

  const routes = composeRoutes(
    plan.headersRoutes,
    contribution,
    [...addedServerRoutes, ...plan.routes],
    input.rootCompute ?? false,
  );
  await writeManifest(stageDir, routes, contribution.compute ?? {});
  await commitStagedArtifact(amplifyDir, stageDir);

  return {
    amplifyDir,
    fileCount: files.length,
    routeCount: routes.length,
    agreedServerAssets: conflicts.agreed,
    warnings,
    pendingServer: false,
    deployedServerAssets,
    clientFiles,
  };
}

const STAGE_PREFIX = ".stage-";
const RETIRE_PREFIX = ".retire-";
const MANIFEST_NAME = "deployment-manifest.json";

/**
 * Staging lives inside `.amplify`, so it sits on the deployment's own
 * filesystem: a `.amplify` symlinked to a separate artifact volume publishes
 * with the same renames as a plain directory, never EXDEV.
 */
async function createStageDir(amplifyDir: string): Promise<string> {
  await fs.promises.mkdir(amplifyDir, { recursive: true });
  return fs.promises.mkdtemp(path.join(amplifyDir, STAGE_PREFIX));
}

/** The manifest publishes last: a reader mid-publish sees the previous
 *  manifest or the new one, never none and never one naming files that have
 *  not landed yet. */
function publishOrder(entries: string[]): string[] {
  return [...entries].sort(
    (a, b) =>
      Number(a === MANIFEST_NAME) - Number(b === MANIFEST_NAME) ||
      (a < b ? -1 : a > b ? 1 : 0),
  );
}

/**
 * Moves a staged entry over its live counterpart. A file replaces atomically.
 * Anything the operating system refuses to replace in place (a directory,
 * for example) first moves aside into the commit's retire directory, so the
 * previous release is never deleted before its replacement is in place. A
 * same-volume rename is the norm because staging lives inside `.amplify`. A
 * rare cross-device entry still publishes by copy.
 */
async function replaceEntry(
  from: string,
  to: string,
  retire: () => Promise<string>,
): Promise<void> {
  try {
    await fs.promises.rename(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
  }
  try {
    await fs.promises.rename(to, path.join(await retire(), path.basename(to)));
  } catch {
    // the occupant vanished between attempts
  }
  try {
    await fs.promises.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.promises.cp(from, to, { recursive: true });
    await fs.promises.rm(from, { recursive: true, force: true });
  }
}

/**
 * Publishes a fully assembled staging directory as the entire `.amplify/`
 * artifact: every staged entry replaces its live counterpart, then stale
 * leftovers of the previous artifact are removed (the cross-process emit lock
 * stays). Everything slow or fallible already happened in staging, and the
 * previous release keeps serving until each entry's replacement lands.
 */
async function commitStagedArtifact(
  amplifyDir: string,
  stageDir: string,
): Promise<void> {
  let retireDir: string | null = null;
  const retire = async () =>
    (retireDir ??= await fs.promises.mkdtemp(
      path.join(amplifyDir, RETIRE_PREFIX),
    ));
  const staged = publishOrder(await fs.promises.readdir(stageDir));
  for (const entry of staged) {
    await replaceEntry(
      path.join(stageDir, entry),
      path.join(amplifyDir, entry),
      retire,
    );
  }
  const keep = new Set([EMIT_LOCK, path.basename(stageDir), ...staged]);
  if (retireDir) keep.add(path.basename(retireDir));
  for (const entry of await fs.promises.readdir(amplifyDir)) {
    if (keep.has(entry)) continue;
    await fs.promises.rm(path.join(amplifyDir, entry), {
      recursive: true,
      force: true,
    });
  }
  if (retireDir) {
    await fs.promises.rm(retireDir, { recursive: true, force: true });
  }
}

export type CompletionOutcome =
  /** The withheld deployment is complete. */
  | "completed"
  /** The packaged server was replaced with this build's revision. */
  | "refreshed"
  /**
   * The static plan on disk does not fit the server: its role (prefix API vs
   * page server) changed since the plan was made, or an earlier withhold
   * already lost the plan. The manifest is withheld until a client build
   * replans.
   */
  | "needs-client-plan"
  /** The server still cannot start, so the manifest stays withheld. */
  | "incomplete";

export interface CompletionResult {
  amplifyDir: string;
  outcome: CompletionOutcome;
  /** Server-emitted asset files merged into the static half. */
  addedAssets: number;
  /** Every server-owned static file after this refresh (for the next one). */
  deployedServerAssets: string[];
  /** Shared files' agreed content hashes after this reconcile. */
  agreedServerAssets: Record<string, { hash: string; at: number }>;
  warnings: string[];
}

/**
 * Finishes or refreshes the deployment's compute half from a server-side
 * build: repackages the declared server against the `.amplify/` a client
 * build produced, completing a deferred manifest or replacing a packaged
 * revision with the one this build wrote. Returns null when no client
 * output exists to complete.
 *
 * The deployment must stay deployable-or-withheld at every step: when the
 * server's role changed (its old static plan routes the wrong things) or its
 * imports still cannot resolve (it would 502), the manifest is withheld the
 * same way an unbuilt entrypoint withholds it.
 */
export async function completeServerPackaging(options: {
  root: string;
  rootCompute: boolean;
  base: string;
  contribute: (amplifyDir: string) => Promise<ManifestContribution>;
  headerRules?: HeaderRule[];
  /** When set, the server cannot run: withhold instead of packaging. */
  incompleteReason?: string | null;
  /** The calling producer's fresh outputs. */
  serverAssets?: ServerEmittedAssets[] | null;
  /**
   * Every other live producer's recorded outputs with its refresh recency:
   * the refresh reconciles the whole server inventory, so a completion
   * deploys files a withheld earlier refresh never copied, and disagreeing
   * bytes are judged by which producers made a current choice, not by which
   * build ran last.
   */
  otherClaims?: ServerAssetClaim[];
  /** Static files the calling producer deposited before (replace/retire). */
  previousServerAssets?: string[];
  /** Shared files' last agreed content hashes (see ServerAssetsState). */
  agreedServerAssets?: Record<string, { hash: string; at: number }>;
  /** The state revision this reconcile commits as. */
  revision?: number;
  /**
   * Files other server environments own: never retired here, and an emitted
   * file already on disk under such a name is co-claimed, not skipped.
   * Otherwise the other owner's later removal would delete a file this
   * environment still serves.
   */
  protectedFiles?: ReadonlySet<string>;
  /**
   * The client build's recorded inventory (public, static-root-relative). A
   * file in it is the client's, whatever any server claims: server packaging
   * never writes, holds, owns or retires it. This enforces the documented
   * client precedence from the recorded inventory instead of inferring it
   * from ownership bookkeeping.
   */
  clientFiles?: ReadonlySet<string>;
  /**
   * The client build's base, remembered in the state: cacheControl rules,
   * clean-URL regeneration and the unmatched-rule diagnostics evaluate
   * against the client's static plan whatever base the refreshing build
   * itself uses.
   */
  staticBase?: string;
  /**
   * The app's resolved appType: when this refresh changes the set of html
   * documents under the client's base, their extensionless and directory
   * routes are regenerated by the same rules the full client plan uses.
   */
  appType?: AppType;
  /**
   * The client's routing contract, consulted only when `appType` is absent
   * and the retained plan is ambiguous: no rewrites and no html under the
   * client's base, from a client that had nothing to plan html routing for.
   * A provider is invoked lazily, exactly when the ambiguity arises. The
   * caller can re-resolve the client's own config there, because a function
   * config may give the refreshing invocation a different appType than the
   * half that owns routing. An unambiguous plan still decides for itself.
   */
  appTypeFallback?: AppType | (() => AppType | Promise<AppType>);
}): Promise<CompletionResult | null> {
  const amplifyDir = path.join(options.root, ".amplify");
  const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
  const pendingPath = path.join(amplifyDir, PENDING_MANIFEST);
  const headerRules = options.headerRules ?? [];
  const claims: ServerAssetClaim[] = [
    { outputs: options.serverAssets ?? [], lastRefresh: 0, caller: true },
    ...(options.otherClaims ?? []),
  ];
  const mergedAssets = claims.flatMap((claim) => claim.outputs);
  const callerOwned = new Set(options.previousServerAssets ?? []);
  const allOwned = new Set([...callerOwned, ...(options.protectedFiles ?? [])]);

  let planRoutesOnDisk: RouteConfiguration[] | null;
  let headersRoutes: RouteConfiguration[];
  let plannedRootCompute: boolean;
  let completedPending = false;
  if (fs.existsSync(pendingPath)) {
    const pending = JSON.parse(await fs.promises.readFile(pendingPath, "utf8"));
    planRoutesOnDisk = pending.routes;
    headersRoutes = pending.headersRoutes ?? [];
    plannedRootCompute = Boolean(pending.rootCompute);
    completedPending = true;
  } else if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(
      await fs.promises.readFile(manifestPath, "utf8"),
    );
    const routes = manifest.routes as RouteConfiguration[];
    // Everything compute-targeting is the previous contribution and is rebuilt
    // below. Headers rules ride ahead of it, the static plan behind it.
    headersRoutes = routes.filter((route) => route.target?.kind === "headers");
    planRoutesOnDisk = routes.filter(
      (route) =>
        route.target?.kind !== "compute" &&
        route.fallback?.kind !== "compute" &&
        route.target?.kind !== "headers",
    );
    plannedRootCompute = routes.some(
      (route) =>
        route.source === ROOT_COMPUTE_SOURCE &&
        route.target?.kind === "compute",
    );
  } else {
    return null;
  }

  const withhold = async (): Promise<CompletionResult> => {
    await fs.promises.rm(manifestPath, { force: true });
    await writePending(amplifyDir, {
      routes: planRoutesOnDisk,
      headersRoutes,
      rootCompute: plannedRootCompute,
    });
    return {
      amplifyDir,
      outcome: "incomplete",
      addedAssets: 0,
      deployedServerAssets: options.previousServerAssets ?? [],
      agreedServerAssets: options.agreedServerAssets ?? {},
      warnings: [],
    };
  };

  if (options.incompleteReason) {
    return withhold();
  }
  if (planRoutesOnDisk === null || plannedRootCompute !== options.rootCompute) {
    // A previous withhold already lost the plan, or the role changed: only a
    // client build can replan the static half.
    await fs.promises.rm(manifestPath, { force: true });
    await writePending(amplifyDir, {
      routes: null,
      headersRoutes,
      rootCompute: options.rootCompute,
    });
    return {
      amplifyDir,
      outcome: "needs-client-plan",
      addedAssets: 0,
      deployedServerAssets: options.previousServerAssets ?? [],
      agreedServerAssets: options.agreedServerAssets ?? {},
      warnings: [],
    };
  }

  // Judged here, after the nothing-to-complete and withhold returns: a
  // server-only build with no deployment on disk defers every shared-URL
  // decision to the build that merges the halves, which is the one that
  // knows the client's inventory. The judging still happens before any
  // mutation below.
  const conflicts = assertNoServerAssetConflicts(options.root, claims, {
    destDir: path.join(amplifyDir, "static"),
    callerOwned,
    allOwned,
    clientOwned: options.clientFiles,
    agreed: options.agreedServerAssets ?? {},
    revision: options.revision ?? 0,
  });

  // The entire next revision (compute contribution, the merged static tree
  // and the manifest) is assembled in a staging directory, like the client
  // emit. A refresh that fails anywhere (a server syntax error, a reconcile
  // error mid-copy) leaves the last complete artifact byte-intact, and the
  // staging directory is removed on every exit.
  const stageDir = await createStageDir(amplifyDir);
  try {
    const contribution = await options.contribute(stageDir);
    const realStatic = path.join(amplifyDir, "static");
    const destDir = path.join(stageDir, "static");
    if (fs.existsSync(realStatic)) {
      await fs.promises.cp(realStatic, destDir, { recursive: true });
    } else {
      await fs.promises.mkdir(destDir, { recursive: true });
    }
    let addedAssets = 0;
    const {
      owned,
      retired,
      immutable: serverImmutable,
      missing,
    } = await copyServerAssets(options.root, mergedAssets, destDir, {
      callerOwned,
      otherOwned: options.protectedFiles,
      clientOwned: options.clientFiles,
      winners: conflicts.winners,
      heldBytes: conflicts.heldBytes,
    });
    const deployedServerAssets = owned;
    const clientBase = options.staticBase ?? options.base;
    const clientBasePrefix = clientBase.split("/").filter(Boolean).join("/");
    const underClientBase = (key: string): string | null => {
      if (clientBasePrefix === "") return key;
      return key.startsWith(clientBasePrefix + "/")
        ? key.slice(clientBasePrefix.length + 1)
        : null;
    };
    const staticFiles = await walk(destDir);
    const ownedSet = new Set(owned);
    // When the state records no client appType, the retained plan identifies
    // the client's routing contract: a catch-all rewrite is the spa
    // signature, any rewrite at all means mpa, and a plan with html but no
    // rewrites is custom. A plan with neither (a client that built no html at
    // all) is ambiguous, and only then is the caller's fallback consulted:
    // the client's own resolved contract, not this invocation's. Judged
    // before any route is dropped below, against the html the plan already
    // served (this refresh's own copies excluded).
    const planHadHtml = staticFiles.some(
      (key) =>
        key.endsWith(".html") &&
        !ownedSet.has(key) &&
        underClientBase(key) !== null,
    );
    const resolveAmbiguous = async (): Promise<AppType> => {
      if (planHadHtml) return "custom";
      const fallback = options.appTypeFallback;
      return (
        (typeof fallback === "function" ? await fallback() : fallback) ??
        "custom"
      );
    };
    const resolvedAppType: AppType =
      options.appType ??
      inferAppType(planRoutesOnDisk, clientBase) ??
      (await resolveAmbiguous());
    // The exact route of any file other owners keep deployed is untouchable.
    // An html document's extensionless spelling can equal a real file's URL
    // (an extensionless client file beside `<name>.html`), and that file's
    // route and its configured policy must survive a refresh it is not part
    // of. The actual inventory decides, not the spelling.
    const protectedSources = new Set<string>();
    for (const key of staticFiles) {
      if (!ownedSet.has(key)) protectedSources.add(fileRouteSource("/", key));
    }
    // Exact routes drop for every owned and retired file. An html document
    // also drops its extensionless and directory variants, which are
    // regenerated below for the files that still exist: a renamed document
    // must lose its old clean URLs and gain its new ones.
    const dropSources = new Set<string>();
    for (const key of [...owned, ...retired]) {
      dropSources.add(fileRouteSource("/", key));
      const relative = underClientBase(key);
      if (relative !== null) {
        for (const source of htmlSupportSources(relative, clientBase)) {
          if (!protectedSources.has(source)) dropSources.add(source);
        }
      }
    }
    planRoutesOnDisk = planRoutesOnDisk.filter(
      (route) => !dropSources.has(route.source),
    );
    // Exact routes ahead of the plan, with the same policy calculation the
    // client plan uses: an explicit override must beat a grouped assets route
    // and the automatic policy, whichever build order made the file appear.
    // Each file routes at its public path, and its cacheControl rules stay
    // anchored at the client's base like every other file's.
    const added: RouteConfiguration[] = [];
    for (const key of owned) {
      const automatic = serverImmutable.has(key)
        ? IMMUTABLE_CACHE_CONTROL
        : DEFAULT_CACHE_CONTROL;
      added.push({
        source: fileRouteSource("/", key),
        target: {
          kind: "static",
          cacheControl: cacheControlForPublicKey(
            headerRules,
            clientBase,
            key,
            automatic,
          ),
        },
      });
      addedAssets++;
    }
    // Clean-URL regeneration, by the same rules the full client plan applies:
    // the owned html documents under the client's base, plus any client page
    // whose own variant routes the drop above took (a shared directory
    // spelling), get the same routes a fresh build would plan. A page
    // server plans no clean URLs, so none are regenerated for it.
    const support: RouteConfiguration[] = [];
    if (!options.rootCompute) {
      const baseRelativeFiles = staticFiles
        .map(underClientBase)
        .filter((file): file is string => file !== null);
      const context: HtmlRouteContext = {
        appType: resolvedAppType,
        base: clientBase,
        fileSet: new Set(baseRelativeFiles),
        headerRules,
        missingUri: missingTargetUri(baseRelativeFiles.sort(), clientBase),
      };
      const regenerate = new Set<string>();
      for (const key of owned) {
        const relative = underClientBase(key);
        if (relative !== null && relative.endsWith(".html")) {
          regenerate.add(relative);
        }
      }
      for (const key of options.clientFiles ?? []) {
        const relative = underClientBase(key);
        if (relative === null || !relative.endsWith(".html")) continue;
        if (regenerate.has(relative)) continue;
        if (
          htmlSupportSources(relative, clientBase).some((source) =>
            dropSources.has(source),
          )
        ) {
          regenerate.add(relative);
        }
      }
      for (const relative of [...regenerate].sort()) {
        for (const route of [
          ...htmlCleanUrlRoutes(relative, context),
          ...indexDirectoryPolicyRoutes(relative, context),
        ]) {
          // A full build would emit this route too, shadowed behind the real
          // file's exact route. Prepended here it would shadow the file
          // instead, so the protected exact route stays the answer.
          if (!protectedSources.has(route.source)) support.push(route);
        }
      }
    }
    planRoutesOnDisk = [...added, ...support, ...planRoutesOnDisk];

    const routes = composeRoutes(
      headersRoutes,
      contribution,
      planRoutesOnDisk,
      options.rootCompute,
    );
    await writeManifest(stageDir, routes, contribution.compute ?? {});
    // The server build has contributed everything it will: the static
    // inventory is complete, so a rule that matches no file here matches no
    // deployed file. Judged against the staged tree's public paths, before it
    // publishes.
    const warnings = [
      ...conflicts.warnings,
      ...missingAssetWarnings(missing),
      ...unmatchedRuleWarnings(headerRules, clientBase, staticFiles),
    ];
    // Publish: every staged entry replaces its live counterpart, and the
    // previous release serves until its replacement lands. The state file and
    // the emit lock stay untouched beside them.
    let retireDir: string | null = null;
    const retire = async () =>
      (retireDir ??= await fs.promises.mkdtemp(
        path.join(amplifyDir, RETIRE_PREFIX),
      ));
    for (const entry of publishOrder(await fs.promises.readdir(stageDir))) {
      await replaceEntry(
        path.join(stageDir, entry),
        path.join(amplifyDir, entry),
        retire,
      );
    }
    if (retireDir) {
      await fs.promises.rm(retireDir, { recursive: true, force: true });
    }
    await fs.promises.rm(pendingPath, { force: true });
    return {
      amplifyDir,
      outcome: completedPending ? "completed" : "refreshed",
      addedAssets,
      deployedServerAssets,
      agreedServerAssets: conflicts.agreed,
      warnings,
    };
  } finally {
    await fs.promises.rm(stageDir, { recursive: true, force: true });
  }
}

/**
 * Withholds a manifest that still deploys compute after its declaration
 * disappeared: a server-side build with nothing to package must not leave the
 * previous server deployable. Returns true when something was withheld. The
 * next client build replans the deployment without the server.
 */
export async function withholdStaleCompute(root: string): Promise<boolean> {
  const amplifyDir = path.join(root, ".amplify");
  const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
  if (!fs.existsSync(manifestPath)) return false;
  const manifest = JSON.parse(await fs.promises.readFile(manifestPath, "utf8"));
  if (Object.keys(manifest.compute ?? {}).length === 0) return false;
  const routes = manifest.routes as RouteConfiguration[];
  await fs.promises.rm(manifestPath, { force: true });
  await writePending(amplifyDir, {
    routes: null,
    headersRoutes: routes.filter((route) => route.target?.kind === "headers"),
    rootCompute: false,
  });
  return true;
}

function unmatchedRuleWarnings(
  rules: HeaderRule[],
  base: string,
  files: string[],
): string[] {
  return unmatchedCacheControlRules(rules, base, files).map(
    (rule) =>
      `the cacheControl rule for "${rule.path}" matched no deployed file, so it changes nothing`,
  );
}

/**
 * Headers rules first (they apply to whatever serves, compute included), then
 * prefix routes ahead of the static plan. A page server's root catch-all goes
 * after it, so emitted assets keep their static routes and caching.
 */
function composeRoutes(
  headersRoutes: RouteConfiguration[],
  contribution: ManifestContribution,
  plan: RouteConfiguration[],
  rootCompute: boolean,
): RouteConfiguration[] {
  const contributed = contribution.routes ?? [];
  if (!rootCompute) return [...headersRoutes, ...contributed, ...plan];
  const root = contributed.filter(
    (route) => route.source === ROOT_COMPUTE_SOURCE,
  );
  const prefixes = contributed.filter(
    (route) => route.source !== ROOT_COMPUTE_SOURCE,
  );
  return [...headersRoutes, ...prefixes, ...plan, ...root];
}

/** The appType the plan's rewrites imply, or null when they imply none. */
function inferAppType(
  routes: RouteConfiguration[],
  base: string,
): AppType | null {
  const catchAll = spaCatchAllSource(base);
  let sawRewrite = false;
  for (const route of routes) {
    if (route.target?.kind !== "rewrite") continue;
    if (route.source === catchAll) return "spa";
    sawRewrite = true;
  }
  return sawRewrite ? "mpa" : null;
}

function staticBaseDir(amplifyDir: string, base: string): string {
  const baseSegments = base.split("/").filter(Boolean);
  return path.join(amplifyDir, "static", ...baseSegments);
}

/** One producer's claim on the merged inventory, with its refresh recency. */
export interface ServerAssetClaim {
  outputs: ServerEmittedAssets[];
  /** The producer's last successful refresh revision (0 = none yet). */
  lastRefresh: number;
  /** True for the producer whose build is running. */
  caller?: boolean;
}

/**
 * Validates the merged server outputs before anything is wiped or copied,
 * deciding each shared URL the same way whichever producer ran last:
 *
 * - All claimants emitting the same bytes is the shared content-hashed norm.
 *   Once at least two producers claim the file, its bytes are recorded as the
 *   file's agreed value, with the revision that first established them.
 * - A disagreement on a URL the client build also emits only warns: the
 *   client's copy serves.
 * - Otherwise, where claimants disagree, each is either current (the running
 *   build, or a producer that refreshed since the agreed bytes were
 *   established) or stale (a recorded output from before the move). A single
 *   current byte sequence wins the URL, and each stale one gets a warning
 *   naming it. While a current producer still emits the agreed bytes, the
 *   agreed copy keeps serving and the move is held, with a warning. Two or
 *   more current new sequences keep the URL at its last published bytes,
 *   with a warning, and fail when no published copy exists.
 * - Disagreement with no agreement on record (producers that never matched)
 *   fails outright, as do stale records that disagree with no current
 *   claimant, and a single new claimant whose bytes differ from a deployed
 *   copy other producers own.
 *
 * Failing happens before any mutation, so the tree, state and previous
 * deployment survive a failed build intact.
 */
function assertNoServerAssetConflicts(
  root: string,
  claims: ServerAssetClaim[],
  owners?: {
    destDir: string;
    callerOwned: ReadonlySet<string>;
    allOwned: ReadonlySet<string>;
    /** The client's recorded inventory: server builds never decide its URLs. */
    clientOwned?: ReadonlySet<string>;
    agreed: Record<string, { hash: string; at: number }>;
    /** The revision this reconcile will commit as. */
    revision: number;
  },
): {
  warnings: string[];
  agreed: Record<string, { hash: string; at: number }>;
  winners: Map<string, string>;
  /** Disputed files held at their last published bytes (read pre-wipe). */
  heldBytes: Map<string, Buffer>;
} {
  const warnings: string[] = [];
  const winners = new Map<string, string>();
  const heldBytes = new Map<string, Buffer>();
  const relative = (p: string) =>
    path.relative(root, p).split(path.sep).join("/");
  interface Claimant {
    source: string;
    current: boolean;
    lastRefresh: number;
  }
  const byFile = new Map<string, Claimant[]>();
  for (const claim of claims) {
    const lastRefresh =
      claim.caller === true ? (owners?.revision ?? 0) : claim.lastRefresh;
    for (const output of claim.outputs) {
      const outputDir = path.resolve(
        root,
        output.dir.split("/").join(path.sep),
      );
      for (const file of output.files) {
        const source = path.join(outputDir, ...file.split("/"));
        if (!fs.existsSync(source)) continue;
        // One deployment serves one file per public path: two outputs collide
        // only when base plus name coincide, never on the name alone.
        const key = publicAssetPath(output, file);
        const list = byFile.get(key) ?? [];
        const established = owners?.agreed[key]?.at;
        list.push({
          source,
          current:
            claim.caller === true ||
            (established !== undefined && claim.lastRefresh > established),
          lastRefresh,
        });
        byFile.set(key, list);
      }
    }
  }
  const agreed: Record<string, { hash: string; at: number }> = {};
  for (const [file, claimants] of byFile) {
    const previous = owners?.agreed[file];
    const groups = new Map<string, Claimant[]>();
    for (const claimant of claimants) {
      const hash = fileHash(claimant.source);
      if (hash === null) continue;
      const group = groups.get(hash) ?? [];
      group.push(claimant);
      groups.set(hash, group);
    }
    if (groups.size === 0) continue;
    if (groups.size === 1) {
      const [hash] = groups.keys();
      winners.set(file, claimants[0].source);
      if (claimants.length >= 2) {
        // A new value is established at this revision. Re-confirming the
        // same value keeps the mark, so a producer that refreshed since it
        // stays a current voice against later divergence, until every
        // claimant has refreshed since the mark. Then the agreement is mutual
        // again, the confirmations are absorbed, and the next mover is a
        // first mover.
        const mutual = Math.min(
          ...claimants.map((claimant) => claimant.lastRefresh),
        );
        agreed[file] = {
          hash,
          at:
            previous?.hash === hash
              ? mutual > previous.at
                ? (owners?.revision ?? 0)
                : previous.at
              : (owners?.revision ?? 0),
        };
      } else if (previous) {
        agreed[file] = previous;
      }
      // A single new claimant must still match a deployed copy other
      // producers own (its sole live reference), unless it is the owner. A
      // deployed copy the client emitted is not a server reference: the
      // claim loses to client precedence.
      if (
        owners &&
        claimants.length === 1 &&
        !owners.callerOwned.has(file) &&
        owners.allOwned.has(file) &&
        owners.clientOwned?.has(file) !== true
      ) {
        const target = path.join(owners.destDir, ...file.split("/"));
        if (
          fs.existsSync(target) &&
          differentBytes(claimants[0].source, target)
        ) {
          throw new Error(conflictMessage(root, file, claimants[0].source));
        }
      }
      continue;
    }
    // Disagreement among server builds. On a URL the client build emitted
    // the dispute is moot, because the client's copy serves whatever the
    // servers say. No variant is picked, nothing is held, and nothing fails:
    // a first build must not be rejected over a URL its client half owns.
    if (owners?.clientOwned?.has(file) === true) {
      const [first, second] = [...groups.values()].map(
        (group) => group[0].source,
      );
      warnings.push(
        `${relative(first)} and ${relative(second)} emit different bytes at "${file}", a URL the client build also emits. The client build's copy serves (client precedence) whether or not the producers agree`,
      );
      if (previous) agreed[file] = previous;
      continue;
    }
    // Without an agreement on record these producers never matched: no byte
    // sequence has any more right to the URL than another.
    if (!previous) {
      const [first, second] = [...groups.values()].map(
        (group) => group[0].source,
      );
      throw new Error(conflictMessage(root, file, first, second));
    }
    const currentGroups = [...groups.entries()].filter(([, group]) =>
      group.some((claimant) => claimant.current),
    );
    const agreedGroup = currentGroups.find(([hash]) => hash === previous.hash);
    const movingGroups = currentGroups.filter(
      ([hash]) => hash !== previous.hash,
    );
    if (currentGroups.length === 0) {
      // Stale records disagreeing among themselves: an output changed without
      // a refresh. Nothing is authoritative, so fail safe.
      const [first, second] = [...groups.values()].map(
        (group) => group[0].source,
      );
      throw new Error(conflictMessage(root, file, first, second));
    }
    if (agreedGroup !== undefined && movingGroups.length >= 1) {
      // A proposal against a co-owner that re-confirmed the agreed bytes.
      // Indistinguishable from a co-owner about to follow (a rebuild that
      // only touched code), so the agreed copy keeps serving and the move is
      // held, with a warning, until every producer lands on one value.
      winners.set(file, agreedGroup[1][0].source);
      warnings.push(
        `"${file}" is changing: ${relative(movingGroups[0][1][0].source)} emits new bytes while another producer still emits the agreed ones. The deployment keeps the agreed copy until every producer emits the same new value`,
      );
      agreed[file] = previous;
      continue;
    }
    if (movingGroups.length >= 2) {
      // Competing current proposals. A mid-move source edit and a real
      // divergence look identical from here (an earlier proposal is a
      // claimant the next build will replace), so neither proposal may serve
      // and neither build may be falsely rejected: the URL stays at its last
      // published bytes, with a warning, until the producers agree. When no
      // published copy exists to hold, the conflict fails outright. A
      // client-emitted URL never reaches here: the check above already
      // resolved it to the client's copy.
      const target = owners
        ? path.join(owners.destDir, ...file.split("/"))
        : null;
      if (target !== null && fs.existsSync(target)) {
        heldBytes.set(file, fs.readFileSync(target));
        warnings.push(
          `"${file}" has competing new bytes from ${movingGroups
            .map(([, group]) => relative(group[0].source))
            .join(
              " and ",
            )}, so the deployment keeps its current copy until every producer emits the same value`,
        );
        agreed[file] = previous;
        continue;
      }
      const [first, second] = movingGroups.map(([, group]) => group[0].source);
      throw new Error(conflictMessage(root, file, first, second));
    }
    const winnerGroup = currentGroups[0][1];
    winners.set(file, winnerGroup[0].source);
    for (const group of groups.values()) {
      if (group === winnerGroup) continue;
      warnings.push(
        `${relative(group[0].source)} still emits different bytes at "${file}". The current build's copy serves. Rebuild that producer so the release agrees`,
      );
    }
    // The move is in flight: the previous agreement stays the anchor until
    // every claimant lands on one value.
    agreed[file] = previous;
  }
  return { warnings, agreed, winners, heldBytes };
}

function fileHash(file: string): string | null {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

function conflictMessage(
  root: string,
  file: string,
  first: string,
  second?: string,
): string {
  const relative = (p: string) =>
    path.relative(root, p).split(path.sep).join("/");
  const other =
    second === undefined
      ? "the copy another server build already deployed"
      : relative(second);
  return `two server builds emit "${file}" with different bytes: ${relative(first)} and ${other}. One deployment serves one file per URL. Give the outputs distinct names (a hashed file name), or rebuild the stale producer so the bytes agree`;
}

/**
 * Reconciles server-emitted assets with the static half, tracking ownership.
 * A current server file replaces a copy any server build owns (stale bytes
 * from an earlier build, or a co-owner's identical hashed file), claiming
 * ownership either way, and never replaces a client-emitted file of the same
 * name. A file the caller owned that no build emits is retired from disk. A
 * recorded asset missing from its output is reported, and a deployed copy
 * of it is kept instead of silently dropped. Outputs are ordered
 * caller-first, so a caller's fresh build wins a URL it owns. Conflicts were
 * already judged by assertNoServerAssetConflicts on the same inputs, before
 * any mutation.
 */
async function copyServerAssets(
  root: string,
  outputs: ServerEmittedAssets[],
  destDir: string,
  owners: {
    /** Files the calling producer deposited before (replace or retire). */
    callerOwned: ReadonlySet<string>;
    /** Files other producers own on disk (claim or overwrite, never retire). */
    otherOwned?: ReadonlySet<string>;
    /**
     * The client build's recorded inventory: these URLs are the client's and
     * are never written, held, owned or retired here, even when stale
     * bookkeeping says a server owns one, so a poisoned ownership record
     * heals instead of overwriting the client's file.
     */
    clientOwned?: ReadonlySet<string>;
    /** For a contested file, the source whose bytes serve (see conflicts). */
    winners?: ReadonlyMap<string, string>;
    /** Disputed files held at their last published bytes. */
    heldBytes?: ReadonlyMap<string, Buffer>;
  },
): Promise<{
  /** Public (static-root-relative) paths owned after this reconcile. */
  owned: string[];
  retired: string[];
  immutable: Set<string>;
  missing: string[];
}> {
  const { callerOwned, otherOwned, clientOwned, winners, heldBytes } = owners;
  const owned: string[] = [];
  const current = new Set<string>();
  const immutable = new Set<string>();
  const missing: string[] = [];
  const targetOf = (key: string) => path.join(destDir, ...key.split("/"));
  const fileAt = (candidate: string): boolean => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  const directoryAt = (candidate: string): boolean => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  };

  // Pass 1: decide, without writing, which public keys are current, which
  // sources serve them, and which held copies apply. Disputed files stay at
  // their last published bytes, whatever any producer's output says, until
  // the producers agree. The hold applies only between server builds: a URL
  // the client emitted already serves the client's bytes, and client
  // precedence forbids writing a held copy over them or recording the path
  // as server-owned. Without a recorded client inventory, a deployed file no
  // server owns is treated the same way.
  const heldWrites: Array<{ key: string; bytes: Buffer }> = [];
  for (const [key, bytes] of heldBytes ?? []) {
    if (clientOwned?.has(key)) continue;
    const serverOwned = callerOwned.has(key) || otherOwned?.has(key) === true;
    if (!serverOwned && fileAt(targetOf(key))) continue;
    heldWrites.push({ key, bytes });
    current.add(key);
  }
  const copies: Array<{
    key: string;
    source: string;
    serverOwned: boolean;
    file: string;
  }> = [];
  for (const output of outputs) {
    // One joined argument, not spread segments: a cross-drive Windows output
    // falls back to an absolute record, which resolve() must take whole.
    const outputDir = path.resolve(root, output.dir.split("/").join(path.sep));
    for (const file of output.files) {
      const key = publicAssetPath(output, file);
      if (current.has(key)) continue;
      const source = path.join(outputDir, ...file.split("/"));
      const serverOwned =
        (callerOwned.has(key) || otherOwned?.has(key) === true) &&
        clientOwned?.has(key) !== true;
      if (!fs.existsSync(source)) {
        missing.push(`${file} (expected in ${output.dir})`);
        if (serverOwned && fileAt(targetOf(key))) {
          // Keep the deployed copy and the ownership: deleting a served file
          // because its build output vanished would 404 a healthy renderer.
          current.add(key);
          owned.push(key);
        }
        continue;
      }
      // A contested file is served by the decided winner, not by whichever
      // producer happened to be iterated first.
      const winner = winners?.get(key);
      if (winner !== undefined && path.resolve(winner) !== path.resolve(source))
        continue;
      current.add(key);
      if (output.immutable.includes(file)) immutable.add(key);
      copies.push({ key, source, serverOwned, file });
    }
  }

  // Pass 2: retire obsolete owned paths before installing replacements, and
  // prune the directories retirement emptied. A release may turn a file into
  // a directory of that name, or a directory back into a file, and the
  // replaced shape must be gone before the new one lands.
  const retired: string[] = [];
  const pruneEmptyAncestors = async (key: string): Promise<void> => {
    const stop = path.resolve(destDir);
    let dir = path.dirname(targetOf(key));
    while (path.resolve(dir) !== stop) {
      try {
        await fs.promises.rmdir(dir);
      } catch {
        return; // not empty, or already gone with its parent
      }
      dir = path.dirname(dir);
    }
  };
  for (const key of callerOwned) {
    if (current.has(key) || otherOwned?.has(key) || clientOwned?.has(key)) {
      continue;
    }
    retired.push(key);
    await fs.promises.rm(targetOf(key), { force: true });
    await pruneEmptyAncestors(key);
  }

  // Pass 3: write. A directory at the file's target that holds only empty
  // directories is removed, since no file needs it. One that holds any file,
  // or a file on the parent chain, is a shape conflict: one URL serves one
  // shape, and rerunning a build cannot resolve two owners emitting
  // incompatible shapes, so the merge fails naming both.
  const ownerOf = (key: string): string => {
    if (clientOwned?.has(key)) return "the client build";
    if (callerOwned.has(key) || otherOwned?.has(key)) {
      return "another server build";
    }
    return "the previous deployment";
  };
  const install = async (
    key: string,
    write: (target: string) => Promise<void>,
  ): Promise<void> => {
    const target = targetOf(key);
    if (directoryAt(target)) {
      const occupants = await walk(target);
      if (occupants.length > 0) {
        const blocker = `${key}/${occupants[0]}`;
        throw new Error(
          `a server build emits a file at "${key}", but the deployment serves a directory there holding ${occupants.length} file(s), including "${blocker}" from ${ownerOf(blocker)}. One URL serves one shape: rename one side, or remove the directory's files`,
        );
      }
      await fs.promises.rm(target, { recursive: true, force: true });
    }
    const segments = key.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      const ancestor = segments.slice(0, depth).join("/");
      if (fileAt(targetOf(ancestor))) {
        throw new Error(
          `a server build emits a file at "${key}", but the deployment serves a file at "${ancestor}" from ${ownerOf(ancestor)}. One URL serves one shape: rename one side so a path and its parent are not both files`,
        );
      }
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await write(target);
  };
  for (const { key, bytes } of heldWrites) {
    await install(key, (target) => fs.promises.writeFile(target, bytes));
    owned.push(key);
  }
  for (const { key, source, serverOwned } of copies) {
    if (fileAt(targetOf(key)) && !serverOwned) continue;
    await install(key, (target) => fs.promises.copyFile(source, target));
    owned.push(key);
  }
  return { owned, retired, immutable, missing };
}

function differentBytes(a: string, b: string): boolean {
  try {
    const first = fs.readFileSync(a);
    const second = fs.readFileSync(b);
    return !first.equals(second);
  } catch {
    return false;
  }
}

function missingAssetWarnings(missing: string[]): string[] {
  return missing.map(
    (entry) =>
      `a recorded server-emitted asset is missing from its build output: ${entry}. Rerun the server build (vite build --ssr) so the deployment carries current bytes`,
  );
}

/**
 * The deployed html files that came from `publicDir` verbatim (same bytes,
 * not only the same name). A built template overwrites a same-named public
 * file in the output and must stay the renderer's.
 */
function publicDirHtml(
  destDir: string,
  files: string[],
  publicDir: string | null,
): Set<string> {
  const fromPublic = new Set<string>();
  if (!publicDir) return fromPublic;
  for (const file of files) {
    if (!file.endsWith(".html")) continue;
    const publicFile = path.join(publicDir, ...file.split("/"));
    try {
      const copied = fs.readFileSync(path.join(destDir, ...file.split("/")));
      if (copied.equals(fs.readFileSync(publicFile))) fromPublic.add(file);
    } catch {
      // not a publicDir file
    }
  }
  return fromPublic;
}

async function writePending(
  amplifyDir: string,
  pending: {
    routes: RouteConfiguration[] | null;
    headersRoutes: RouteConfiguration[];
    rootCompute: boolean;
  },
): Promise<void> {
  await fs.promises.writeFile(
    path.join(amplifyDir, PENDING_MANIFEST),
    JSON.stringify(pending, null, 2) + "\n",
  );
}

async function writeManifest(
  amplifyDir: string,
  routes: RouteConfiguration[],
  compute: HostingManifest["compute"],
): Promise<void> {
  // Loaded on first use: deployment-manifest imports its schema as a JSON
  // module, which Node.js 22 before 22.12 reports with an experimental-feature
  // warning, so a static import would print it on every Vite command.
  const { validateHostingManifest } =
    await import("@aws-amplifygen3/deployment-manifest");
  const { assertValidRegex } =
    await import("@aws-amplifygen3/deployment-manifest/regex");
  for (const route of routes) {
    assertValidRegex(route.source);
  }
  const manifest = validateHostingManifest({
    version: 1,
    routes,
    compute,
    staticAssets: "static",
  });
  await fs.promises.writeFile(
    path.join(amplifyDir, "deployment-manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
}

function overlaps(a: string, b: string): boolean {
  const contains = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!relative.startsWith("..") && !path.isAbsolute(relative))
    );
  };
  return contains(a, b) || contains(b, a);
}

/**
 * Every file under `dir`, dir-relative POSIX, symlinks followed: the same
 * materialized tree `fs.cp(..., { dereference: true })` ships, so a client
 * output a plugin linked into place is inventoried like a copied one. A link
 * cycle is visited once. A broken link is skipped, and the copy itself still
 * fails with an error on it.
 */
async function walk(dir: string): Promise<string[]> {
  const files: string[] = [];
  // Guards cycles only (a link back to an ancestor), not distinct links to
  // one directory: the dereferencing copy materializes every spelling, so
  // the inventory must list every spelling too.
  const ancestors = new Set<string>();
  const visit = async (current: string): Promise<void> => {
    let real: string;
    try {
      real = await fs.promises.realpath(current);
    } catch {
      return;
    }
    if (ancestors.has(real)) return;
    ancestors.add(real);
    try {
      await visitEntries(current);
    } finally {
      ancestors.delete(real);
    }
  };
  const visitEntries = async (current: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(absolute);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          await visit(absolute);
        } else if (stat.isFile()) {
          files.push(path.relative(dir, absolute).split(path.sep).join("/"));
        }
        continue;
      }
      if (entry.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (entry.isFile()) {
        files.push(path.relative(dir, absolute).split(path.sep).join("/"));
      }
    }
  };
  await visit(dir);
  return files.sort();
}
