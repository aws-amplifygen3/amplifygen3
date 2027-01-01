import type { Plugin, ResolvedConfig } from "vite";
import * as viteModule from "vite";
import * as fs from "fs";
import * as path from "path";
import {
  decodePercentRuns,
  escapeRegex,
  normalizeBase,
} from "./canonical-path.js";
import {
  collectImmutableFiles,
  collectWorkerHashedFiles,
  wrapAssetFileNames,
  consumedWorkerSources,
  recordWorkerEvidence,
  referencedAssetNames,
  type WorkerEvidence,
  type WorkerUrlAssets,
  type WorkerUrlRecord,
} from "./hashed-files.js";
import {
  EMIT_LOCK,
  completeServerPackaging,
  emitAmplifyOutput,
  withholdStaleCompute,
  type ServerEmittedAssets,
} from "./emit.js";
import {
  FETCH_HANDLER_HELP,
  bufferStream,
  emitSsrRuntime,
  fetchServerWrapper,
  injectIntoHtmlStream,
  pickFetchHandler,
  type HtmlInjection,
  settleHtmlBody,
  toFetchRequest,
  writeFetchResponse,
  type MultiplexedApi,
} from "./fetch-handler.js";
import { findUnresolvedLocalImports } from "./imports.js";
import { scanDocumentFetches } from "./markup-fetch.js";
import { cssFetchedUrls } from "./css-fetch.js";
import { engineShakingFor, liveFileUrlReferences } from "./ref-liveness.js";
import {
  allServerOutputs,
  buildIdentity,
  producerKey,
  protectedFilesExcept,
  pruneRemovedProducers,
  readServerAssetsState,
  serverAssetsStatePath,
  splitDeployedByProducer,
  supersedeEarlierReleases,
  unionedRuntimeConditions,
  writeServerAssetsState,
  type ServerAssetsState,
} from "./server-assets-state.js";
import { forwardRequest, routesToCompute } from "./local-routing.js";
import {
  assertValidHeaderRules,
  type AppType,
  type HeaderRule,
} from "./routes.js";
import {
  allocatePort,
  contributeDeclaredServer,
  findProjectRoot,
  loadDeclaredServer,
  proxyEntries,
  runDeclaredServer,
  type DeclaredServer,
} from "./server.js";

const PLUGIN_NAME = "amplify";
const ENTRYPOINT_POLL_MS = 300;
/** The generated HTTP server in front of an `amplify({ ssr })` entry. */
const SSR_WRAPPER = "__amplify-ssr-server.mjs";
const SSR_COMPUTE_NAME = "ssr";

// Deployment writers (the client emit and every server build's refresh)
// serialize per project root: across plugin instances in this process, and
// across processes (parallel `vite build` npm scripts) through a lock inside
// `.amplify` itself. Two writers interleaving on `.amplify` can each see the
// other's half missing and strand the deployment as a pending manifest.
const emitLocks = new Map<string, Promise<unknown>>();
const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 120_000;
const LOCK_HEARTBEAT_MS = 5_000;
const LOCK_POLL_MS = 100;

function withEmitLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = emitLocks.get(key) ?? Promise.resolve();
  const locked = () => withProcessLock(key, task);
  const run = previous.then(locked, locked);
  emitLocks.set(
    key,
    run.catch(() => undefined),
  );
  return run;
}

/**
 * A cross-process mutex for one project root: a directory inside `.amplify`
 * (mkdir is atomic), refreshed while held so a crashed holder goes stale and
 * is stolen. It lives with the deployment because every process that can
 * write `.amplify` sees the same lock, which a per-process temp dir does not
 * guarantee (task runners set distinct TMPDIRs). The emit's wipe preserves
 * this one entry. After `LOCK_WAIT_MS` the build proceeds anyway, so a wedged
 * lock cannot deadlock every future build.
 */
async function withProcessLock<T>(
  root: string,
  task: () => Promise<T>,
): Promise<T> {
  const lock = path.join(root, ".amplify", EMIT_LOCK);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (!acquired && Date.now() < deadline) {
    try {
      fs.mkdirSync(lock);
      acquired = true;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmdirSync(lock);
          continue;
        }
      } catch {
        continue; // released between attempts, so retry immediately
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
  const heartbeat = acquired
    ? setInterval(() => {
        try {
          const now = new Date();
          fs.utimesSync(lock, now, now);
        } catch {
          // stolen as stale, but the work is already past the races it guards
        }
      }, LOCK_HEARTBEAT_MS)
    : null;
  heartbeat?.unref();
  try {
    return await task();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (acquired) {
      try {
        fs.rmdirSync(lock);
      } catch {
        // already stolen as stale
      }
    }
    try {
      // Taking the lock created `.amplify`, and a task that wrote nothing (an
      // ssr build with no declaration, say) must leave no trace. The removal
      // is non-recursive, so only an empty directory goes.
      fs.rmdirSync(path.dirname(lock));
    } catch {
      // the deployment lives here
    }
  }
}

export interface AmplifyOptions {
  /**
   * Production response rules: `headers` apply to every deployed response for
   * matching base-relative paths (compute responses included), and
   * `cacheControl` replaces a matching static file's automatic policy. `*`
   * matches within a path segment and a double-star across segments. When
   * several rules match, the last one wins. Vite's `server.headers` and
   * `preview.headers` apply only locally, while these rules deploy.
   */
  headers?: HeaderRule[];
  /**
   * The SSR build's entry serves every page the emitted assets do not. It
   * must export a fetch handler (`export default (request) => Response`,
   * `export default { fetch }`, or a named `fetch` export), which is packaged
   * behind the deployment's root route inside a generated HTTP server, so the
   * entry needs no listener and `amplify.jsonc` needs no servers block. The
   * entry is taken from the ssr environment's bundle. `entry` names the
   * source module for `vite dev` when the config's `build.ssr` or
   * ssr-environment input does not. An
   * `amplify.jsonc` server with prefix routes (`["/api"]`) composes with this
   * option: the deployment runs one compute, so the generated server boots
   * the API on an internal port and proxies its prefixes there. A declared
   * server with `routes: ["/"]` conflicts, because only one server can own
   * the pages. `include` names project-relative files or directories packaged
   * with the server beyond its traced dependency closure. It is the explicit
   * contract for files the handler selects at runtime (a template, locale or
   * data file picked from a variable). A directory includes its whole
   * subtree.
   */
  ssr?: boolean | { entry?: string; include?: string[] };
}

/**
 * Everything mutable that one build owns, from configResolved through
 * closeBundle: its resolved config and project root, the declaration it
 * packages, and every evidence collection its hooks accumulate. A shared
 * amplify() instance handed to overlapping projects resolves the state per
 * hook from the context, so each project packages from its own state. Watch
 * cycles reuse their build's state. `immutable`, `workerEvidence` and
 * `workerUrlAssets` accumulate across cycles on purpose, and the rest is reset
 * or replaced per cycle as the per-field comments in the hooks describe.
 */
interface BuildState {
  config: ResolvedConfig;
  projectRoot: string;
  declaredServer: DeclaredServer | null;
  /** The directory this build was invoked from, project-root-relative POSIX.
   *  The packaged compute starts there, so the server's relative file reads
   *  resolve as they do when it runs from that directory. Empty when the
   *  invocation directory is the project root or outside it. */
  invocationDir: string;
  /** The generated wrapper in front of the `amplify({ ssr })` entry, written
   *  by this build's ssr writeBundle (root-relative POSIX), and the built
   *  entry it fronts (wrapper-directory-relative POSIX). */
  ssrWrapper: string | null;
  ssrEntryName: string | null;
  /** Never cleared: watch rebuilds only add names, and entries for files
   *  missing from disk are ignored at emission. */
  immutable: Set<string>;
  /** Client html files emitted as explicit URL assets (`./terms.html?url`):
   *  a page-owning server must not intercept them. */
  urlAssetHtml: Set<string>;
  /** Environments whose bundle reached disk this cycle: a failed build
   *  produces no writeBundle, and closeBundle must not emit then. */
  wroteEnvironments: Set<string>;
  /** Where the bundler actually wrote, per writeBundle. */
  writtenDirs: Set<string>;
  /** Every server output's emitted assets, per environment, accumulated
   *  across a cycle's writeBundles and replaced on the next cycle. */
  serverAssetRecords: Map<string, ServerEmittedAssets[]>;
  /** The entry-module ids each server environment built this cycle. */
  serverEntryIds: Map<string, Set<string>>;
  /** The built entry chunk files each server environment emitted this cycle,
   *  project-root-relative POSIX. They identify the build that produced the
   *  packaged entry, and so the directory the compute starts in. */
  serverBuiltEntries: Map<string, Set<string>>;
  /** Entry chunks the ssr environment emitted this cycle. */
  ssrEntryChunks: Set<string>;
  /** File names the inner worker builds provably hashed. */
  workerEvidence: WorkerEvidence;
  /** Asset names the inner worker builds referenced as URLs, per worker
   *  source. A worker rebuild replaces its record, and records are never
   *  cleared. */
  workerUrlAssets: WorkerUrlAssets;
  /** Asset names `experimental.renderBuiltUrl` was handed, with host ids. */
  builtUrlAssets: Map<string, Set<string>>;
  /** File names the engine resolved through `resolveFileUrl`, per
   *  environment, per render. */
  fileUrlObservations: Map<string, Set<string>>;
}

/** The config-hook tag that marks a resolution as `vite preview`. */
const PREVIEW_RESOLUTION_TAG = "__amplifyGen3PreviewResolution";

/**
 * One dev or preview server's own session: the resolved config it serves,
 * its project root and declaration, and the port its declared server child
 * listens on. Two servers sharing one amplify() instance each keep their own.
 */
interface ServeSession {
  config: ResolvedConfig;
  projectRoot: string;
  declaredServer: DeclaredServer | null;
  devPort: number | null;
  appOwnsDevServer: boolean;
}

/**
 * Turns `vite build` output into an Amplify Gen 3 deployment. Add it last in
 * the `plugins` array of `vite.config.ts`, so plugins that write extra output
 * files run first. After a build, `.amplify/` holds the deployment manifest
 * and static assets.
 *
 * A server declared in `amplify.jsonc` (`servers.<name>` with `entrypoint`
 * and `routes`) joins the deployment as its compute half: an API behind its
 * prefixes, or, with `routes: ["/"]`, a page server (native Vite SSR) that
 * answers everything the emitted assets do not. `vite dev` and `vite preview`
 * run it locally behind the same routes. A server-side build (`--ssr`, an SSR
 * environment) repackages the server into the deployment, whatever the build
 * order.
 */
export function amplify(options: AmplifyOptions = {}): Plugin[] {
  const headerRules = options.headers ?? [];
  assertValidHeaderRules(headerRules);
  // Normalized opt-in: null when off, else the (possibly empty) settings.
  const ssrServe: { entry?: string; include?: string[] } | null =
    options.ssr === true ? {} : options.ssr || null;

  let config: ResolvedConfig;
  // Every mutable artifact of one build lives on that build's own state,
  // adopted at configResolved and resolved per hook from the context's
  // top-level config. A single amplify() instance handed to several
  // overlapping projects packages each project from its own root, config and
  // evidence, never a sibling's. States are keyed weakly by the build's own
  // top-level resolved config and released with the build. The caller's
  // inline options object cannot serve as the key, since two overlapping
  // build() calls may share it. A watch session keeps one state across its
  // cycles. Builder environments coordinate through the persisted
  // server-assets state file, never through shared in-memory state.
  const buildStates = new WeakMap<object, BuildState>();
  // The most recently adopted build, for contexts that cannot name theirs.
  let fallbackBuild: BuildState | null = null;
  const buildFor = (context: unknown): BuildState | null => {
    const environment = (
      context as { environment?: { getTopLevelConfig?: () => unknown } }
    ).environment;
    const top = environment?.getTopLevelConfig?.();
    if (top !== null && typeof top === "object") {
      const found = buildStates.get(top as object);
      if (found) return found;
    }
    return fallbackBuild;
  };
  const newBuildState = (
    resolved: ResolvedConfig,
    root: string,
  ): BuildState => ({
    config: resolved,
    projectRoot: root,
    declaredServer: null,
    invocationDir: "",
    ssrWrapper: null,
    ssrEntryName: null,
    immutable: new Set(),
    urlAssetHtml: new Set(),
    wroteEnvironments: new Set(),
    writtenDirs: new Set(),
    serverAssetRecords: new Map(),
    serverEntryIds: new Map(),
    serverBuiltEntries: new Map(),
    ssrEntryChunks: new Set(),
    workerEvidence: new Set(),
    workerUrlAssets: new Map(),
    builtUrlAssets: new Map(),
    fileUrlObservations: new Map(),
  });
  /** Adopt (or create) the state for the build this resolved config views. */
  const adoptBuildState = async (
    resolved: ResolvedConfig,
  ): Promise<BuildState> => {
    let build = buildStates.get(resolved as unknown as object);
    const resolvedRoot = findProjectRoot(resolved.root);
    if (!build) {
      build = newBuildState(resolved, resolvedRoot);
      build.declaredServer = await loadDeclaredServer(
        resolvedRoot,
        consoleLogger,
      );
      fallbackBuild = build;
    } else {
      build.config = resolved;
      if (resolvedRoot !== build.projectRoot) {
        build.projectRoot = resolvedRoot;
        build.declaredServer = await loadDeclaredServer(
          resolvedRoot,
          consoleLogger,
        );
      }
    }
    assertOneServerDeclaration(build.declaredServer);
    buildStates.set(resolved as unknown as object, build);
    return build;
  };
  // Asset file names the engine resolved through `resolveFileUrl` in this
  // render, recorded per environment on the owning build's state. The
  // bundler resolves exactly the references that survive tree-shaking into
  // the output, so an observation is a per-render proof of consumption.
  // Rollup, and Rolldown 1.2.1 and later, call the hook. For earlier Rolldown,
  // which never does, the plugin falls back to the reachability analysis.
  // The recorder is an `order: "pre"` hook that defers, so a plugin's own
  // `resolveFileUrl` still decides the URL.
  const recordFileUrl: FileUrlObserver = (context, fileName) => {
    const build = buildFor(context);
    if (!build) return;
    const key = environmentName(context);
    const observed = build.fileUrlObservations.get(key) ?? new Set<string>();
    observed.add(fileName);
    build.fileUrlObservations.set(key, observed);
  };
  // One dev or preview server's own session: its resolved config, root,
  // declaration and allocated port, keyed weakly by the resolved config that
  // `server.config` names in the server hooks. Two servers on one shared
  // preset never trade declarations, ports or middleware-mode flags.
  const serveSessions = new WeakMap<object, ServeSession>();
  // Decided once per plugin instance: a restart re-resolves the config with
  // the same instance, and must keep behaving as the session started (test
  // runners set VITEST for the processes they spawn, not mid-session).
  let inertServe: boolean | null = null;
  // Each dev generation's teardown, keyed by the listening httpServer.
  // `server.restart()` reuses that server, so the restarted generation's child
  // and watchers go first while a sibling server's generation stays up.
  const devCleanups = new WeakMap<object, () => Promise<void>>();
  const consoleLogger = {
    info: (message: string) => console.log(`[${PLUGIN_NAME}] ${message}`),
    warn: (message: string) => console.warn(`[${PLUGIN_NAME}] ${message}`),
  };

  // Per-hook, never from instance state: with `builder.sharedPlugins` a single
  // instance serves every environment and configResolved runs once per
  // environment view. The last one (often ssr) overwrites `config`, so
  // `config.build.ssr` cannot answer "which output is this".
  const environmentName = (context: unknown): string => {
    const environment = (context as { environment?: { name?: string } })
      .environment;
    if (environment?.name !== undefined) return environment.name;
    return config.build.ssr ? "ssr" : "client";
  };
  // The build's own consumer declaration: an environment named anything
  // (`widget`) can be a client build, and only `consumer: "server"` builds may
  // repackage the deployed server.
  const isServerBuild = (context: unknown): boolean => {
    const environment = (
      context as {
        environment?: { config?: { consumer?: string } };
      }
    ).environment;
    if (environment?.config?.consumer !== undefined) {
      return environment.config.consumer === "server";
    }
    return Boolean(config.build.ssr);
  };
  // Only Vite's deployable client environment. Secondary client-consumer
  // environments build browser artifacts that are not this deployment.
  const isClientOutput = (context: unknown): boolean =>
    environmentName(context) === "client" && !isServerBuild(context);

  const rootDeclared = (server: DeclaredServer): boolean =>
    server.routes.some((route) => route.replace(/\/+$/, "") === "");

  const assertOneServerDeclaration = (server: DeclaredServer | null) => {
    if (ssrServe && server && rootDeclared(server)) {
      throw new Error(
        `[${PLUGIN_NAME}] amplify({ ssr }) and amplify.jsonc's servers.${server.name} (routes ["/"]) both own page requests. Keep one page server. Prefix routes such as ["/api"] compose with the ssr option instead`,
      );
    }
  };
  /** The current declaration's API, as the generated wrapper multiplexes it. */
  const multiplexedApi = (
    build: BuildState,
    root: string,
    wrapperDir: string,
    state: ServerAssetsState | null,
  ): MultiplexedApi | undefined => {
    const declaredServer = build.declaredServer;
    if (!declaredServer) return undefined;
    const apiDirectory = multiplexedApiWorkingDirectory(
      state,
      declaredServer.entrypoint,
    );
    return {
      entrypoint: path
        .relative(wrapperDir, path.resolve(root, declaredServer.entrypoint))
        .split(path.sep)
        .join("/"),
      prefixes: declaredServer.routes
        .map((route) => route.replace(/\/+$/, ""))
        .filter(Boolean),
      // A plain (not URL-encoded) path, relative to the wrapper directory:
      // the API's own build decides where its relative reads resolve, not the
      // page renderer's. Omitted for a source-only API, which inherits the
      // compute's stable directory instead.
      ...(apiDirectory === undefined
        ? {}
        : {
            workingDirectory: path
              .relative(
                wrapperDir,
                path.join(root, ...apiDirectory.split("/").filter(Boolean)),
              )
              .split(path.sep)
              .join("/"),
          }),
    };
  };

  /**
   * The directories the packaged compute must carry even when no traced file
   * lives in them: the multiplexed API child starts in its own build's
   * directory. Without that directory in the artifact, the API starts in the
   * compute's working directory, where its relative reads resolve against
   * the wrong tree.
   */
  const computeApplicationDirectories = (
    build: BuildState,
    state: ServerAssetsState | null,
  ): string[] => {
    const declaredServer = build.declaredServer;
    if (!ssrServe || !declaredServer) return [];
    const apiDirectory = multiplexedApiWorkingDirectory(
      state,
      declaredServer.entrypoint,
    );
    return apiDirectory === undefined ||
      apiDirectory === "" ||
      apiDirectory === "."
      ? []
      : [apiDirectory];
  };

  /**
   * A remembered wrapper, written by an earlier ssr build (in another process
   * or in an earlier `vite.build()` call on this plugin instance), has the API
   * declaration it was generated against baked in, and that declaration may
   * have been edited, moved or removed since. Packaging it as-is would route
   * new prefixes to the page handler and keep serving a retired API. So the
   * wrapper is regenerated from the current declaration before any packaging
   * that would ship it. Regeneration runs unconditionally because it is
   * idempotent when nothing changed. When the remembered entry is missing
   * from disk, the record is dropped so the manifest is withheld instead.
   */
  const syncRememberedSsrWrapper = (
    build: BuildState,
    root: string,
    state: ServerAssetsState | null,
  ): void => {
    if (!ssrServe || !state?.ssrServer) return;
    const remembered = state.ssrServer;
    const wrapperPath = path.resolve(root, remembered.entrypoint);
    const wrapperDir = path.dirname(wrapperPath);
    if (!fs.existsSync(path.join(wrapperDir, ...remembered.entry.split("/")))) {
      delete state.ssrServer;
      return;
    }
    try {
      fs.writeFileSync(
        wrapperPath,
        fetchServerWrapper(
          remembered.entry,
          multiplexedApi(build, root, wrapperDir, state),
        ),
      );
      emitSsrRuntime(wrapperDir);
    } catch {
      delete state.ssrServer;
    }
  };

  /**
   * The server this deployment packages: the declared one, the generated
   * wrapper in front of the `amplify({ ssr })` entry, or, when a prefix API
   * is declared alongside the option, the wrapper multiplexing both. That
   * wrapper boots the API on an internal port and proxies its prefixes there,
   * since a deployment runs one compute. The wrapper comes from this
   * process's server build, or from remembered state when the client build
   * runs alone.
   */
  const effectiveServer = (
    build: BuildState,
    state: ServerAssetsState | null,
  ): DeclaredServer | null => {
    const declaredServer = build.declaredServer;
    if (declaredServer && !ssrServe) return declaredServer;
    if (!ssrServe) return null;
    const entrypoint = build.ssrWrapper ?? state?.ssrServer?.entrypoint;
    if (!entrypoint) return null;
    // One compute packages both graphs, so the declared includes ride along.
    const include = [
      ...(ssrServe.include ?? []),
      ...(declaredServer?.include ?? []),
    ];
    const included = include.length > 0 ? { include } : {};
    return declaredServer
      ? {
          name: declaredServer.name,
          entrypoint,
          routes: [...declaredServer.routes, "/"],
          ...included,
        }
      : { name: SSR_COMPUTE_NAME, entrypoint, routes: ["/"], ...included };
  };
  /**
   * Why the effective server cannot package: the wrapper's own import graph
   * and, when multiplexed, the declared API entry's too. The API entry runs
   * in its own child process, out of the wrapper's static reach.
   */
  const effectiveIncompleteReason = (
    build: BuildState,
    root: string,
    server: DeclaredServer,
  ): string | null => {
    const own = serverIncompleteReason(root, server);
    if (own || !ssrServe || !build.declaredServer) return own;
    return serverIncompleteReason(root, build.declaredServer);
  };

  /**
   * The SSR entry's source module for dev, as a Vite module URL: the option's
   * `entry`, the config's `build.ssr`, or the ssr environment's single input.
   * The bundle names the built entry, but dev has no bundle.
   */
  const ssrDevEntry = (resolved: ResolvedConfig): string | null => {
    const ssrBuild = (
      resolved as unknown as {
        environments?: Record<
          string,
          {
            build?: { ssr?: unknown; rollupOptions?: { input?: unknown } };
          }
        >;
      }
    ).environments?.ssr?.build;
    let fromInput: string | undefined;
    const input = ssrBuild?.rollupOptions?.input;
    if (typeof input === "string") {
      fromInput = input;
    } else if (Array.isArray(input)) {
      if (input.length === 1 && typeof input[0] === "string") {
        fromInput = input[0];
      }
    } else if (input && typeof input === "object") {
      const values = Object.values(input as Record<string, string>);
      if (values.length === 1) fromInput = values[0];
    }
    const chosen =
      ssrServe?.entry ??
      (typeof ssrBuild?.ssr === "string" ? ssrBuild.ssr : undefined) ??
      fromInput;
    if (!chosen) return null;
    const absolute = path.resolve(resolved.root, chosen);
    // Not a file on disk: a plugin-provided id (`virtual:pages`) that the
    // module graph resolves. A filesystem spelling of it would 500.
    if (!fs.existsSync(absolute)) return chosen;
    const relative = path
      .relative(resolved.root, absolute)
      .split(path.sep)
      .join("/");
    return relative.startsWith("..")
      ? `/@fs/${absolute.split(path.sep).join("/")}`
      : `/${relative}`;
  };

  const amplifyConfigPaths = (root: string): string[] =>
    ["amplify.jsonc", "amplify.json"].map((name) => path.join(root, name));

  const vitest = (command: string): boolean => {
    if (command !== "serve") return false;
    inertServe ??= Boolean(process.env.VITEST);
    return inertServe;
  };

  // Ahead of every user plugin: the engine stops a `resolveFileUrl` chain at
  // the first non-null result, so a user's own `order: "pre"` hook on an
  // earlier plugin would consume the resolution before a recorder on the
  // main (enforce "post") plugin ever saw it. The observer defers every call.
  // What it records per render is exactly the set of references the engine
  // kept.
  const observer: Plugin = {
    name: `${PLUGIN_NAME}:file-url-observer`,
    enforce: "pre",

    buildStart() {
      registerFileUrlSink(
        (this as { environment?: unknown }).environment,
        recordFileUrl,
      );
    },

    renderStart() {
      registerFileUrlSink(
        (this as { environment?: unknown }).environment,
        recordFileUrl,
      );
      buildFor(this)?.fileUrlObservations.set(environmentName(this), new Set());
    },

    resolveFileUrl: {
      order: "pre",
      handler(reference: { fileName?: string }) {
        if (typeof reference.fileName === "string") {
          broadcastFileUrl(this, reference.fileName);
        }
        // Defer: the recording must never preempt how the URL resolves.
        return null;
      },
    },
  };

  const plugin: Plugin = {
    name: PLUGIN_NAME,
    // As late as a plugin can run, so output written by other plugins'
    // generate hooks is included in the deployment.
    enforce: "post",

    async config(_userConfig, env) {
      // Vitest resolves the app's own vite config for its test runs (it sets
      // VITEST and always resolves with command "serve", whatever --mode
      // says). Spawning the declared server or touching proxies there is
      // never wanted. Real builds keep full behavior.
      if (vitest(env.command)) return undefined;
      // `vite preview` is visible only here. The returned tag merges into
      // this resolution's own config and, on Vite 6, 7 and 8, rides the
      // spread into its resolved config. configResolved, where the final
      // root and base are known, reads it per resolution, so overlapping
      // servers on one preset never trade preview mode.
      if (env.command === "serve" && env.isPreview === true) {
        return { [PREVIEW_RESOLUTION_TAG]: true } as import("vite").UserConfig;
      }
      return undefined;
    },

    async configResolved(resolved) {
      config = resolved;
      if (resolved.command === "build" && resolved.build.lib) {
        throw new Error(
          `[${PLUGIN_NAME}] library mode (build.lib) produces a package, not a site. Remove the Amplify plugin from this build`,
        );
      }
      if (vitest(resolved.command)) return;

      if (resolved.command === "serve") {
        // The resolved root is the truth the session anchors to: a late
        // root-selecting `config` hook has already applied here.
        const root = findProjectRoot(resolved.root);
        const session: ServeSession = {
          config: resolved,
          projectRoot: root,
          declaredServer: await loadDeclaredServer(root, consoleLogger),
          devPort: null,
          // An application that embeds Vite (`server.middlewareMode`) into
          // its own SSR server is the declared server: starting or proxying
          // to a second copy of it would double every startup effect.
          appOwnsDevServer: Boolean(resolved.server?.middlewareMode),
        };
        assertOneServerDeclaration(session.declaredServer);
        if (session.declaredServer && !session.appOwnsDevServer) {
          session.devPort = await allocatePort();
        }
        serveSessions.set(resolved as unknown as object, session);

        // Preview serves the built deployment. Vite's own static serving is
        // pointed at the deployment's static directory, so a stale or
        // differently configured output directory, retired files and
        // server-emitted assets all behave as deployed, including ranges,
        // ETags, content types and preview headers. This is decided here, on
        // the final root and base, because a late config hook may have
        // changed either, and only for a resolution carrying its own preview
        // tag.
        const isPreview =
          (resolved as unknown as Record<string, unknown>)[
            PREVIEW_RESOLUTION_TAG
          ] === true;
        if (isPreview) {
          const base = normalizeBase(resolved.base ?? "/");
          const staticDir = path.join(
            root,
            ".amplify",
            "static",
            ...base.split("/").filter(Boolean),
          );
          if (readDeployment(root) && fs.existsSync(staticDir)) {
            // Both spellings: Vite 8's preview serves the client
            // environment's outDir, 6 and 7 the top-level one.
            (resolved.build as { outDir: string }).outDir = staticDir;
            const environments = (
              resolved as {
                environments?: Record<string, { build?: { outDir?: string } }>;
              }
            ).environments;
            if (environments?.client?.build) {
              environments.client.build.outDir = staticDir;
            }
          } else if (readDeployment(root)) {
            // A deployment exists, but not under this preview's base: the
            // packaged static tree lives under the base the build used, so
            // preview falls back to Vite's configured output directory, which
            // may hold an older build. The warning keeps that output from
            // being mistaken for the deployment.
            resolved.logger.warn(
              `[${PLUGIN_NAME}] no packaged static files under base "${base}" in .amplify/static, so vite preview serves the configured outDir instead of the deployment. Preview with the same base the build used`,
            );
          }
        }
        return;
      }
      if (resolved.command === "build") {
        const build = await adoptBuildState(resolved);
        // Worker builds run separately and re-emit their files with every
        // hashing signal stripped. A recorder inside the worker pipeline
        // keeps the inner build's own evidence so hashed worker names stay
        // cacheable.
        recordWorkerEvidence(
          resolved,
          build.workerEvidence,
          build.workerUrlAssets,
        );
        recordBuiltUrlAssets(resolved, build.builtUrlAssets);
        recordFileUrlResolutions(resolved);
        registerFileUrlSink(resolved, recordFileUrl);
        const invokedFrom = path.relative(build.projectRoot, process.cwd());
        build.invocationDir =
          invokedFrom === "" ||
          invokedFrom.startsWith("..") ||
          path.isAbsolute(invokedFrom)
            ? ""
            : invokedFrom.split(path.sep).join("/");
      }
    },

    async configureServer(server) {
      if (vitest("serve")) return;
      const session = serveSessions.get(server.config as unknown as object);
      if (!session) return;
      const config = session.config;
      const declaredServer = session.declaredServer;
      const devPort = session.devPort;
      // A restart resolves a new config and calls this again on the same
      // plugin instance and the same listening httpServer. That generation's
      // child and watchers go first, so the replacement can bind the same dev
      // port, while a sibling server's generation stays up.
      const cleanupKey = (server.httpServer ?? server) as object;
      const previous = devCleanups.get(cleanupKey);
      if (previous) {
        devCleanups.delete(cleanupKey);
        await previous();
      }
      if (session.appOwnsDevServer) {
        if (declaredServer) {
          config.logger.info(
            `[${PLUGIN_NAME}] the app owns the dev server (server.middlewareMode), so servers.${declaredServer.name} is not started or proxied in dev, but vite build still packages it`,
          );
        }
        return;
      }

      // Watched even with no server declared yet: declaring the first one, or
      // deleting or editing the declaration, needs the config hook to run
      // again, so restart Vite the way an edited vite.config does.
      const root = session.projectRoot;
      const configWatches: Array<{
        file: string;
        listener: (current: fs.Stats, previous: fs.Stats) => void;
      }> = amplifyConfigPaths(root).map((file) => ({
        file,
        listener: (current: fs.Stats, previous: fs.Stats) => {
          // fs.watchFile fires once immediately for a missing file, with
          // zeroed stats on both sides. Creation, deletion and edits all
          // restart.
          if (current.mtimeMs === previous.mtimeMs) return;
          if (current.mtimeMs === 0 && previous.mtimeMs === 0) return;
          config.logger.info(
            `[${PLUGIN_NAME}] amplify config changed, restarting vite`,
          );
          void server.restart();
        },
      }));
      for (const { file, listener } of configWatches) {
        fs.watchFile(file, { interval: ENTRYPOINT_POLL_MS }, listener);
      }

      let running: Awaited<ReturnType<typeof runDeclaredServer>> | null = null;
      let entrypointWatch: {
        file: string;
        listener: (current: fs.Stats) => void;
      } | null = null;
      if (declaredServer && devPort !== null) {
        const port = devPort;
        // `node --watch` restarts the server when any imported file changes,
        // not only the entrypoint itself.
        const child = await runDeclaredServer(
          root,
          declaredServer,
          port,
          config.logger,
          { watch: true },
        );
        running = child;
        // Watched directly (Vite's watcher ignores build output directories,
        // where compiled entrypoints commonly live) and even while the file
        // does not exist yet, so a compiler writing it brings the API up.
        entrypointWatch = {
          file: path.resolve(root, declaredServer.entrypoint),
          listener: (current: fs.Stats) => {
            if (current.mtimeMs > 0 && !child.alive()) {
              config.logger.info(
                `[${PLUGIN_NAME}] starting servers.${declaredServer!.name}`,
              );
              void child.restart();
            }
          },
        };
        fs.watchFile(
          entrypointWatch.file,
          { interval: ENTRYPOINT_POLL_MS },
          entrypointWatch.listener,
        );
      }

      let cleaned = false;
      const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        if (entrypointWatch) {
          fs.unwatchFile(entrypointWatch.file, entrypointWatch.listener);
        }
        // Scoped to our own listener: `unwatchFile(file)` alone would also
        // detach any watcher the embedding application registered.
        for (const { file, listener } of configWatches) {
          fs.unwatchFile(file, listener);
        }
        await running?.stop();
      };
      devCleanups.set(cleanupKey, cleanup);
      if (server.httpServer) {
        server.httpServer.once("close", () => void cleanup());
      } else {
        const close = server.close.bind(server);
        server.close = async () => {
          await cleanup();
          await close();
        };
      }

      // The fetch-handler entry serves dev pages through Vite's own module
      // runner, so edits hot-apply the way the SSR guide wires it. When a
      // declared API exists too, this registers after its prefix forwarding.
      const useHandlerMiddleware = (
        originalUrls: WeakMap<object, string>,
      ): boolean => {
        const entry = ssrDevEntry(config);
        if (!entry) {
          config.logger.warn(
            `[${PLUGIN_NAME}] amplify({ ssr }) cannot find the SSR entry for dev. Set ssr: { entry: "src/entry-server.ts" } (or build.ssr). Until then, page requests use Vite's html fallback`,
          );
          return false;
        }
        let warnedAmbiguous = false;
        server.middlewares.use((req, res, next) => {
          void (async () => {
            try {
              const module = await server.ssrLoadModule(entry);
              const handler = pickFetchHandler(module, (message) => {
                if (warnedAmbiguous) return;
                warnedAmbiguous = true;
                config.logger.warn(`[${PLUGIN_NAME}] ${message}`);
              });
              if (!handler) {
                config.logger.warn(
                  `[${PLUGIN_NAME}] the SSR entry exports no fetch handler (${FETCH_HANDLER_HELP}), so Vite's fallback serves the request`,
                );
                return next();
              }
              const url = originalUrls.get(req) ?? req.url ?? "/";
              const request = toFetchRequest(req, res, originalUrls.get(req));
              const response = await handler(request);
              const contentType = (
                response.headers.get("content-type") ?? ""
              ).toLowerCase();
              if (
                response.body !== null &&
                req.method !== "HEAD" &&
                contentType.includes("text/html") &&
                !response.headers.has("content-encoding")
              ) {
                // The parameter value may be quoted (`charset="UTF-8"`), and
                // contentType is already lowercased.
                const charset =
                  /charset\s*=\s*"?([^";\s]*)/.exec(contentType)?.[1] ??
                  "utf-8";
                const settled = await settleHtmlBody(response.body);
                // A complete UTF-8 document gets Vite's full dev HTML
                // transform, so hooks that edit existing markup or inject at
                // body-end behave as they do under native SSR's
                // transformIndexHtml call. A streamed or non-UTF-8 body
                // instead has the probe shell's transform spliced into its
                // bytes, so shells flush immediately and other charsets pass
                // through unchanged.
                if (
                  "complete" in settled &&
                  (charset === "utf-8" || charset === "utf8")
                ) {
                  const html = await server.transformIndexHtml(
                    url,
                    settled.complete.toString("utf8"),
                  );
                  await writeFetchResponse(
                    res,
                    response,
                    bufferStream(Buffer.from(html)),
                  );
                  return;
                }
                const source =
                  "complete" in settled
                    ? bufferStream(settled.complete)
                    : settled.stream;
                if (!contentType.includes("utf-16")) {
                  const snippet = await devHtmlSnippet(server, url);
                  await writeFetchResponse(
                    res,
                    response,
                    injectIntoHtmlStream(source, snippet),
                  );
                  return;
                }
                await writeFetchResponse(res, response, source);
                return;
              }
              await writeFetchResponse(res, response);
            } catch (error) {
              // A closed connection aborted the request. The handler bailing
              // out on its signal is the intended outcome, not an error.
              if (res.destroyed) return;
              (
                server as unknown as {
                  ssrFixStacktrace?: (error: Error) => void;
                }
              ).ssrFixStacktrace?.(error as Error);
              next(error);
            }
          })();
        });
        return true;
      };

      if (ssrServe && !declaredServer) {
        const originalUrls = new WeakMap<object, string>();
        server.middlewares.use((req, _res, next) => {
          if (!originalUrls.has(req)) originalUrls.set(req, req.url ?? "/");
          next();
        });
        return () => void useHandlerMiddleware(originalUrls);
      }

      if (!declaredServer || devPort === null) return;
      const port = devPort;
      const child = running;
      const pageServer = rootDeclared(declaredServer);

      // Forwarding runs after Vite's own middlewares, like the native proxy:
      // CORS and host checks decorate or answer first (Vite 6 installs them
      // after plugin pre-middlewares), and preflights get Vite's own 204.
      // Vite's html fallback rewrites req.url before that point, so the
      // original URL is pinned here, ahead of everything.
      const originalUrls = new WeakMap<object, string>();
      server.middlewares.use((req, _res, next) => {
        if (!originalUrls.has(req)) originalUrls.set(req, req.url ?? "/");
        next();
      });

      // Built from the declaration as finally resolved: a late root-selecting
      // plugin may have replaced both the root and the declaration since the
      // config phase, so nothing is baked into `server.proxy`. Any proxy rule
      // the user configured themselves wins (Vite's proxy middleware already
      // consumed its matches, and this check guards the bypassed ones).
      const prefixes = Object.keys(proxyEntries(declaredServer, port)).map(
        (key) => new RegExp(key),
      );
      const userProxyKeys = Object.keys(config.server?.proxy ?? {});
      return () => {
        if (prefixes.length > 0) {
          server.middlewares.use((req, res, next) => {
            const url = originalUrls.get(req) ?? req.url ?? "/";
            if (!prefixes.some((regex) => regex.test(url))) return next();
            const userOwned = userProxyKeys.some((key) =>
              key.startsWith("^")
                ? new RegExp(key).test(url)
                : url.startsWith(key),
            );
            if (userOwned) return next();
            // Deployed, the prefix always reaches the compute, so a server
            // that is not up yet answers 502 here the same way it would there.
            forwardRequest(port, req, res, url);
          });
        }
        if (ssrServe) {
          // Multiplexed: the declared prefixes went to the API child above,
          // and every remaining page renders through the handler, as deployed.
          void useHandlerMiddleware(originalUrls);
          return;
        }
        if (!pageServer) return;
        // A page server takes what Vite leaves over. Vite's own middlewares
        // (module serving, publicDir, real files, HMR) run first and answer
        // the requests whose static routes the deployment keeps. Everything
        // still unanswered is forwarded instead of served by the html
        // fallback.
        server.middlewares.use((req, res, next) => {
          if (!child || !child.alive()) return next();
          forwardRequest(port, req, res, originalUrls.get(req));
        });
      };
    },

    async configurePreviewServer(server) {
      if (vitest("serve")) return;
      const session = serveSessions.get(server.config as unknown as object);
      if (!session) return;
      const config = session.config;
      const declaredServer = session.declaredServer;
      const root = session.projectRoot;
      let devPort = session.devPort;
      // Preview verifies the deployable artifact: the packaged server from
      // `.amplify/compute`, routed by the manifest that would deploy. The
      // project tree's current declaration does not decide the routing: it
      // may have been edited, renamed or removed since the build.
      const deployment = readDeployment(root);
      let running: Awaited<ReturnType<typeof runDeclaredServer>> | null = null;

      if (deployment?.compute) {
        if (devPort === null) {
          devPort = await allocatePort();
          session.devPort = devPort;
        }
        const port = devPort;
        config.logger.info(
          `[${PLUGIN_NAME}] previewing the packaged ${deployment.compute.name} from ${path.relative(root, deployment.compute.cwd)}`,
        );
        running = await runDeclaredServer(
          root,
          {
            name: deployment.compute.name,
            entrypoint: path.relative(root, deployment.compute.entrypoint),
            routes: ["(packaged routes)"],
          },
          port,
          config.logger,
          {
            entrypointOverride: deployment.compute.entrypoint,
            cwd: deployment.compute.cwd,
            // The packaged launcher's hosted contract, as the emulator
            // speaks it. Test-runner variables are omitted: they would make
            // entrypoints skip their main() when preview runs inside a test
            // harness.
            env: {
              AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`,
              AMPLIFY_APP_NAME: "local",
              AMPLIFY_ENVIRONMENT_NAME: "local",
              AMPLIFY_DEPLOYMENT_ID: "local",
            },
            omitEnv: ["VITEST", "VITEST_POOL_ID", "JEST_WORKER_ID"],
          },
        );
      } else if (deployment) {
        if (declaredServer) {
          config.logger.warn(
            `[${PLUGIN_NAME}] the built deployment has no packaged server, so servers.${declaredServer.name} is not served. Run vite build to package it`,
          );
        }
      } else if (declaredServer && devPort !== null) {
        config.logger.warn(
          `[${PLUGIN_NAME}] no built deployment in .amplify yet, so preview runs the project-tree entrypoint. Run vite build first to preview what deploys`,
        );
        running = await runDeclaredServer(
          root,
          declaredServer,
          devPort,
          config.logger,
          {},
        );
      } else if (ssrServe) {
        config.logger.warn(
          `[${PLUGIN_NAME}] no built deployment in .amplify yet, and amplify({ ssr }) previews only the packaged entry. Run the client and server builds first`,
        );
      }
      if (running) {
        const child = running;
        server.httpServer.once("close", () => void child.stop());
      }

      const fallback =
        declaredServer && devPort !== null
          ? declaredRoutesDecision(config, declaredServer)
          : () => false;
      const port = devPort;
      // Registered before preview's own middlewares, as the deployed route
      // table runs before the static origin. The static half needs no
      // middleware: configResolved pointed preview's own serving at the
      // deployment's static directory.
      server.middlewares.use((req, res, next) => {
        const toCompute = deployment
          ? deployment.compute !== null &&
            routesToCompute(deployment.routes, req)
          : fallback(req.url ?? "/");
        if (toCompute && port !== null) {
          forwardRequest(port, req, res);
          return;
        }
        next();
      });
    },

    buildStart() {
      // Per-render evidence: `renderBuiltUrl` runs again for every cycle's
      // renders, so clearing here keeps stale names from surviving a rebuild.
      buildFor(this)?.builtUrlAssets.clear();
    },

    outputOptions(options) {
      // On Rolldown, each output file's own `immutable` flag decides. On
      // Rollup, the wrapped `assetFileNames` records which assets the
      // file-name template named.
      const meta = (this as { meta?: { rolldownVersion?: string } }).meta;
      if (meta?.rolldownVersion) return null;
      return wrapAssetFileNames(options);
    },

    writeBundle(options, bundle) {
      const build = buildFor(this);
      if (!build) return;
      const config = build.config;
      const projectRoot = build.projectRoot;
      const {
        wroteEnvironments,
        writtenDirs,
        immutable,
        urlAssetHtml,
        serverAssetRecords,
        serverEntryIds,
        serverBuiltEntries,
        ssrEntryChunks,
        workerEvidence,
        workerUrlAssets,
        builtUrlAssets,
        fileUrlObservations,
      } = build;
      const name = environmentName(this);
      const firstOutputOfCycle = !wroteEnvironments.has(name);
      wroteEnvironments.add(name);
      const environmentBase =
        (this as { environment?: { config?: { base?: string } } }).environment
          ?.config?.base ?? config.base;
      const evidence = collectUrlAssetEvidence(this, bundle, workerUrlAssets, {
        root: config.root,
        rawBase: environmentBase,
        isProduction: config.isProduction !== false,
        rolldownVersion: (this as { meta?: { rolldownVersion?: string } }).meta
          ?.rolldownVersion,
        builtUrl: builtUrlAssets,
        fileUrlNames: fileUrlObservations.get(name) ?? new Set(),
      });
      if (isServerBuild(this)) {
        const root = projectRoot;
        const collected = collectServerAssets(
          this,
          config,
          root,
          options as { dir?: string; assetFileNames?: unknown },
          bundle as Parameters<typeof collectImmutableFiles>[1],
          workerEvidence,
          evidence,
        );
        // Accumulated per output within a cycle (a second `output` entry
        // emits its own assets). A new cycle replaces the record, so removed
        // assets retire. The refresh persists it under the emit lock.
        const records = firstOutputOfCycle
          ? []
          : (serverAssetRecords.get(name) ?? []);
        if (collected) records.push(collected);
        serverAssetRecords.set(name, records);
        // The build's entry modules are the producer's identity: what it
        // built, not where it wrote. Files are recorded root-relative.
        const entryIds = firstOutputOfCycle
          ? new Set<string>()
          : (serverEntryIds.get(name) ?? new Set<string>());
        const builtEntries = firstOutputOfCycle
          ? new Set<string>()
          : (serverBuiltEntries.get(name) ?? new Set<string>());
        const builtDir = serverOutputDir(
          this,
          config,
          options as { dir?: string },
        );
        for (const item of Object.values(bundle)) {
          const chunk = item as {
            type: string;
            isEntry?: boolean;
            facadeModuleId?: string | null;
            fileName?: string;
            name?: string;
          };
          if (chunk.type !== "chunk" || !chunk.isEntry) continue;
          if (typeof chunk.fileName === "string") {
            builtEntries.add(
              path
                .relative(root, path.join(builtDir, chunk.fileName))
                .split(path.sep)
                .join("/"),
            );
          }
          const id = chunk.facadeModuleId;
          // Only an entry that is a file on disk is recorded as one: deleting
          // that file later retires the producer. A plugin-supplied id
          // (`virtual:catalogue`, a NUL-prefixed id, or a generated id with
          // no backing file) stays identity but is marked always-virtual, so
          // no pruning mistakes it for a deleted file. A generated
          // project-local path inside the id is stored root-relative, so
          // moving the checkout does not mint a second producer that keeps
          // the old one's assets online.
          entryIds.add(recordedEntryId(root, id, chunk.name));
        }
        serverEntryIds.set(name, entryIds);
        serverBuiltEntries.set(name, builtEntries);
        if (ssrServe && name === "ssr") {
          if (firstOutputOfCycle) ssrEntryChunks.clear();
          for (const item of Object.values(bundle)) {
            const chunk = item as {
              type: string;
              isEntry?: boolean;
              fileName: string;
            };
            if (chunk.type === "chunk" && chunk.isEntry) {
              ssrEntryChunks.add(chunk.fileName);
            }
          }
          if (ssrEntryChunks.size !== 1) {
            throw new Error(
              `[${PLUGIN_NAME}] amplify({ ssr }) packages exactly one SSR entry, and this build emitted ${ssrEntryChunks.size} (${[...ssrEntryChunks].join(", ")}). Keep a single entry (one input, one output), or declare the server in amplify.jsonc instead`,
            );
          }
          const entry = [...ssrEntryChunks][0];
          const outDir = serverOutputDir(
            this,
            config,
            options as { dir?: string },
          );
          fs.writeFileSync(
            path.join(outDir, SSR_WRAPPER),
            fetchServerWrapper(
              entry,
              multiplexedApi(build, root, outDir, null),
            ),
          );
          emitSsrRuntime(outDir);
          build.ssrWrapper = path
            .relative(root, path.join(outDir, SSR_WRAPPER))
            .split(path.sep)
            .join("/");
          build.ssrEntryName = entry;
        }
        return;
      }
      if (!isClientOutput(this)) return;
      // Each cycle's evidence replaces the last's, while a cycle's several
      // outputs still accumulate: a watch rebuild that dropped the `?url`
      // import must stop serving the resource statically.
      if (firstOutputOfCycle) urlAssetHtml.clear();
      const dir = (options as { dir?: string }).dir;
      if (dir) writtenDirs.add(path.resolve(dir));
      collectImmutableFiles(
        options,
        bundle as Parameters<typeof collectImmutableFiles>[1],
        immutable,
      );
      collectWorkerHashedFiles(
        bundle as Parameters<typeof collectImmutableFiles>[1],
        workerEvidence,
        immutable,
      );
      for (const item of Object.values(bundle)) {
        if (isUrlAssetHtml(item, evidence)) {
          urlAssetHtml.add((item as { fileName: string }).fileName);
        }
      }
    },

    closeBundle: {
      order: "post",
      // `closeBundle` is a parallel hook: without `sequential`, an earlier
      // plugin's async closeBundle (a service worker generator) can still be
      // writing files while the deployment is copied. With it, Rollup awaits
      // all of them first.
      sequential: true,
      async handler() {
        const build = buildFor(this);
        if (!build) return;
        const config = build.config;
        const projectRoot = build.projectRoot;
        const invocationDir = build.invocationDir;
        const { wroteEnvironments, writtenDirs, immutable, urlAssetHtml } =
          build;
        const environment = environmentName(this);
        if (!wroteEnvironments.has(environment)) return;
        wroteEnvironments.delete(environment);

        if (isServerBuild(this)) {
          const root = projectRoot;
          const entries = [
            ...(build.serverEntryIds.get(environment) ?? []),
          ].sort();
          await withEmitLock(root, () =>
            refreshServerPackaging(build, root, environment, entries),
          );
          return;
        }
        if (!isClientOutput(this)) return;

        // The client environment can override build options
        // (`environments.client.build.*`), so its resolved config says where
        // the output landed.
        const clientBuild =
          (
            this as {
              environment?: { config?: { build?: typeof config.build } };
            }
          ).environment?.config?.build ?? config.build;
        const rawBase = config.base ?? "/";
        const root = projectRoot;
        const outDir = pickOutDir(
          writtenDirs,
          path.resolve(config.root, clientBuild.outDir),
          config.logger,
        );
        writtenDirs.clear();

        const result = await withEmitLock(root, async () => {
          // Decided inside the lock, as late as possible: a parallel server
          // build may have just written the entrypoint this check needs.
          const state = readServerAssetsState(root);
          if (state) {
            pruneRemovedProducers(state, config, root, config.logger);
            syncRememberedSsrWrapper(build, root, state);
          }
          const server = effectiveServer(build, state);
          const incomplete = server
            ? effectiveIncompleteReason(build, root, server)
            : ssrServe
              ? "has no built entry yet"
              : null;
          const expectsServer = server !== null || ssrServe !== null;
          const serverClaims =
            expectsServer && state
              ? Object.values(state.producers).map((producer) => ({
                  outputs: producer.outputs,
                  lastRefresh: producer.lastRefresh,
                }))
              : null;
          const serverAssets = expectsServer ? allServerOutputs(state) : null;
          // Each renderer's resolved conditions ride its producer record and
          // the client's own ride the state. This pass traces under the
          // union, so a client-side declaration never masks a renderer's, and
          // two named server environments both keep theirs. The client pass
          // owns the client slot: its current resolution replaces the
          // recorded one (cleared when empty) before the condition sets are
          // calculated, so conditions a past release declared and this one
          // retired cannot displace the branch the current runtime selects.
          const ownConditions = ssrRuntimeConditions(config, "ssr");
          const runtimeConditions = unionedRuntimeConditions(
            state ? { ...state, clientConditions: ownConditions } : null,
            ownConditions,
          );
          const emitted = await emitAmplifyOutput({
            root,
            outDir,
            base: normalizeBase(rawBase),
            relativeBase: !rawBase.startsWith("/") && !/^https?:/.test(rawBase),
            assetsDir: clientBuild.assetsDir,
            appType: (config.appType ?? "spa") as AppType,
            immutable,
            urlAssetHtml,
            publicDir:
              config.publicDir &&
              (clientBuild as { copyPublicDir?: boolean }).copyPublicDir !==
                false
                ? path.resolve(config.publicDir)
                : null,
            headerRules,
            // A declared server whose emitted assets were never recorded may
            // still add files, so unmatched-rule warnings wait until they
            // are recorded.
            completeInventory: !expectsServer || serverAssets !== null,
            excludeFiles: metadataFiles(clientBuild),
            serverAssets: serverClaims ?? undefined,
            agreedServerAssets: state?.agreed ?? {},
            revision: (state?.revision ?? 0) + 1,
            rootCompute: server ? rootDeclared(server) : ssrServe !== null,
            deferCompute: incomplete !== null,
            ...(server && incomplete === null
              ? {
                  contribute: (amplifyDir: string) =>
                    contributeDeclaredServer(
                      root,
                      server,
                      amplifyDir,
                      runtimeConditions,
                      // The directory of the build that produced the
                      // packaged entry: a client pass repackages unchanged
                      // compute and must not impose its own.
                      packagedEntryWorkingDirectory(state, server) ??
                        invocationDir,
                      packagingConditionGroups(
                        ownConditions,
                        undefined,
                        state?.producers,
                      ),
                      computeApplicationDirectories(build, state),
                    ),
                }
              : {}),
          });
          if (expectsServer) {
            // The emit erased `.amplify`, this state file included, so the
            // whole state is written back, with ownership split by the
            // producer whose record listed each copied file. A first client
            // build creates the state: the recorded client inventory must
            // exist before any server refresh judges a shared URL, or a clean
            // checkout's first renderer pair could fail a dispute the client
            // owns.
            const next = state ?? { producers: {} };
            splitDeployedByProducer(next, emitted.deployedServerAssets);
            next.agreed = emitted.agreedServerAssets;
            next.revision = (next.revision ?? 0) + 1;
            next.clientFiles = emitted.clientFiles;
            next.staticBase = normalizeBase(rawBase);
            // The client's own appType, beside its base: a later SSR-only
            // refresh regenerates the client plan's routes under the client's
            // routing contract, whatever appType the renderer's config
            // resolves to.
            next.staticAppType = (config.appType ?? "spa") as AppType;
            if (ownConditions.length > 0) next.clientConditions = ownConditions;
            else delete next.clientConditions;
            writeServerAssetsState(root, next);
          }
          return { emitted, server, incomplete };
        });

        for (const warning of configWarnings(config, result.server)) {
          config.logger.warn(`[${PLUGIN_NAME}] ${warning}`);
        }
        for (const warning of result.emitted.warnings) {
          config.logger.warn(`[${PLUGIN_NAME}] ${warning}`);
        }
        if (result.emitted.pendingServer) {
          config.logger.warn(
            `[${PLUGIN_NAME}] servers.${result.server?.name ?? SSR_COMPUTE_NAME} ${result.incomplete}. The deployment manifest is withheld until a build fixes this (vite build --ssr, or the server environment)`,
          );
        }
        config.logger.info(
          `[${PLUGIN_NAME}] wrote ${path.relative(config.root, result.emitted.amplifyDir) || "."}` +
            ` (${result.emitted.fileCount} files, ${result.emitted.routeCount} routes` +
            (result.server && !result.emitted.pendingServer
              ? `, server "${result.server.name}")`
              : ")"),
        );
      },
    },
  };

  return [observer, plugin];

  /**
   * A server-side build (`vite build --ssr`, an SSR environment in builder
   * mode, or a separate second command) just rewrote the server's code:
   * repackage it into the deployment the client build produced, completing a
   * withheld manifest or replacing the packaged revision. Build order does
   * not matter: whichever build runs last leaves both halves current. A
   * declaration that disappeared, or a server that cannot start, withholds
   * instead: the on-disk deployment must never outlive what the tree can
   * rebuild.
   */
  async function refreshServerPackaging(
    build: BuildState,
    root: string,
    environment: string,
    entries: string[],
  ): Promise<void> {
    const config = build.config;
    const declaredServer = build.declaredServer;
    const invocationDir = build.invocationDir;
    const { serverAssetRecords, serverBuiltEntries } = build;
    const state = readServerAssetsState(root) ?? { producers: {} };
    // Producers whose config or entry file is gone can never rebuild. This
    // refresh retires their deployed files along with its own stale ones.
    const pruned = pruneRemovedProducers(state, config, root, config.logger);
    // Recorded under what it built (environment, config file and entry
    // modules), so an independent producer of the default "ssr" environment
    // (a different entry, whatever its mode or output directory) never
    // overwrites or retires this one's assets. Any earlier build of the same
    // entries (another mode, a moved --outDir) is an earlier release: this
    // build supersedes it, and its files retire below with this producer's
    // own stale ones.
    const identity = buildIdentity(config, root);
    const key = producerKey(environment, identity.config, entries);
    const superseded = supersedeEarlierReleases(
      state,
      environment,
      identity.config,
      entries,
      config.logger,
    );
    const outputs =
      serverAssetRecords.get(environment) ??
      state.producers[key]?.outputs ??
      [];
    // This environment's own resolved conditions replace its record's, so
    // dropped declarations retire with the rebuild. Packaging still traces
    // under the union of every live producer's conditions and the client's.
    const runtimeConditions = ssrRuntimeConditions(config, environment);
    // Persisted before packaging: a client build in another process must see
    // this build's emitted assets even when there is nothing to refresh yet.
    state.producers[key] = {
      environment,
      ...identity,
      entries,
      outputs,
      deployed: state.producers[key]?.deployed ?? [],
      // Recency advances only on success, below. The early write exists so
      // a parallel client build sees this build's outputs.
      lastRefresh: state.producers[key]?.lastRefresh ?? 0,
      conditions: [...runtimeConditions],
      // This build's invocation directory, on this build's own record: the
      // packaged compute starts where the build that produced its entry ran,
      // and an ancillary server environment built from another directory
      // owns only its own record.
      workingDirectory: invocationDir,
      builtEntries: [
        ...(serverBuiltEntries.get(environment) ??
          state.producers[key]?.builtEntries ??
          []),
      ],
    };
    if (ssrServe && build.ssrWrapper && build.ssrEntryName) {
      state.ssrServer = {
        entrypoint: build.ssrWrapper,
        entry: build.ssrEntryName,
      };
    }
    // The server build owns the packaged working directory: the renderer's
    // relative reads must resolve where its build command ran, whatever
    // directory a later client-only pass runs from.
    state.workingDirectory = invocationDir;
    // Regenerated after this build's own record is in the state: the
    // wrapper's multiplexed-API block resolves the API's working directory
    // through its entry's producer, and this build may be that producer.
    syncRememberedSsrWrapper(build, root, state);
    const server = effectiveServer(build, state);
    if (!server) {
      // Nothing to package yet, but what this build produced is recorded: an
      // ancillary environment built before the page entry exists must still
      // leave its record (its working directory included) for the build that
      // eventually packages the server. Only a deployment that declares a
      // server gets a state file at all: a plain SSR build with nothing
      // declared writes none.
      if (ssrServe || declaredServer) writeServerAssetsState(root, state);
      if (await withholdStaleCompute(root)) {
        config.logger.warn(
          `[${PLUGIN_NAME}] the deployment packages a server that nothing declares, so the manifest is withheld. Run vite build to emit the deployment without it`,
        );
      }
      return;
    }
    const packagingConditions = unionedRuntimeConditions(
      state,
      runtimeConditions,
    );
    // Persisted early so a parallel client build sees this build's outputs,
    // but the state file's current bytes are saved first: a candidate the
    // packaging rejects must not stay recorded as a producer, or rerunning
    // the last successful build would fail the same conflict forever. The
    // record commits exactly when packaging succeeds, withholds, or has
    // nothing to complete yet.
    const persistedState = readPersistedStateBytes(root);
    writeServerAssetsState(root, state);
    // Files other producers deposited stay theirs: a shared content-hashed
    // asset is not retired while another server build still emits it, and an
    // emitted file already on disk under such a name is co-claimed. The
    // refresh reconciles every producer's recorded outputs, so a completion
    // deploys what an earlier withheld refresh never copied, and bytes are
    // judged against the other producers' real builds.
    const otherClaims = Object.entries(state.producers)
      .filter(([other]) => other !== key)
      .map(([, producer]) => ({
        outputs: producer.outputs,
        lastRefresh: producer.lastRefresh,
      }));
    const nextRevision = (state.revision ?? 0) + 1;
    let result: Awaited<ReturnType<typeof completeServerPackaging>>;
    try {
      result = await completeServerPackaging({
        root,
        rootCompute: rootDeclared(server),
        base: normalizeBase(config.base ?? "/"),
        headerRules,
        incompleteReason: effectiveIncompleteReason(build, root, server),
        serverAssets: outputs,
        otherClaims,
        previousServerAssets: [
          ...state.producers[key].deployed,
          ...superseded,
          ...pruned,
        ],
        agreedServerAssets: state.agreed ?? {},
        revision: nextRevision,
        protectedFiles: protectedFilesExcept(state, key),
        staticBase: state.staticBase ?? normalizeBase(config.base ?? "/"),
        // Without a recorded `staticAppType`, the packaging infers the
        // client's contract from the retained plan itself, which the
        // renderer's own config invocation cannot be trusted to know. When
        // the plan is ambiguous (no rewrites and no html, as from a client
        // that built no html yet), the client's own config resolution
        // decides, computed lazily the way a client build resolves it.
        ...(state.staticAppType
          ? { appType: state.staticAppType }
          : { appTypeFallback: () => clientResolvedAppType(config) }),
        ...(state.clientFiles
          ? { clientFiles: new Set(state.clientFiles) }
          : {}),
        contribute: (amplifyDir: string) =>
          contributeDeclaredServer(
            root,
            server,
            amplifyDir,
            packagingConditions,
            // Resolved through the entry's own producer: an ancillary server
            // environment's refresh repackages the page compute too, and must
            // not impose its own invocation directory.
            packagedEntryWorkingDirectory(state, server) ?? invocationDir,
            packagingConditionGroups(
              runtimeConditions,
              state.clientConditions,
              state.producers,
            ),
            computeApplicationDirectories(build, state),
          ),
      });
    } catch (error) {
      restorePersistedStateBytes(root, persistedState);
      throw error;
    }
    if (!result) return;
    if (result.outcome === "completed" || result.outcome === "refreshed") {
      // The merge deployed every producer's files. Each is attributed to the
      // producer whose record lists it, as the client emit does. Only a
      // successful refresh advances this producer's recency: a failed or
      // withheld one must not make its recorded outputs look like a current
      // choice, or a conflicting release could never be retried.
      splitDeployedByProducer(state, result.deployedServerAssets);
      state.agreed = result.agreedServerAssets;
      state.revision = nextRevision;
      state.producers[key].lastRefresh = nextRevision;
    } else {
      state.producers[key].deployed = result.deployedServerAssets;
    }
    writeServerAssetsState(root, state);
    for (const warning of result.warnings) {
      config.logger.warn(`[${PLUGIN_NAME}] ${warning}`);
    }
    switch (result.outcome) {
      case "completed":
      case "refreshed":
        config.logger.info(
          `[${PLUGIN_NAME}] packaged servers.${server.name} from this server build` +
            (result.outcome === "completed"
              ? ", which completes the deployment"
              : "") +
            (result.addedAssets > 0
              ? ` (+${result.addedAssets} server-emitted assets)`
              : ""),
        );
        return;
      case "needs-client-plan":
        config.logger.warn(
          `[${PLUGIN_NAME}] servers.${server.name}'s routes do not match the static plan on disk, so the manifest is withheld. Run the client build (vite build) to replan`,
        );
        return;
      case "incomplete":
        config.logger.warn(
          `[${PLUGIN_NAME}] servers.${server.name} ${effectiveIncompleteReason(build, root, server)}, so the manifest is withheld instead of deploying 502s`,
        );
        return;
    }
  }
}

/** The state file's current bytes, for restoring after a rejected refresh. */
function readPersistedStateBytes(root: string): Buffer | null {
  try {
    return fs.readFileSync(serverAssetsStatePath(root));
  } catch {
    return null;
  }
}

function restorePersistedStateBytes(root: string, bytes: Buffer | null): void {
  try {
    if (bytes === null) {
      fs.rmSync(serverAssetsStatePath(root), { force: true });
    } else {
      fs.writeFileSync(serverAssetsStatePath(root), bytes);
    }
  } catch {
    // Best effort: the failed build already reports its own error.
  }
}

/**
 * Why the declared server cannot run if packaged from the files on disk: a
 * missing entrypoint, or a static local import chain that resolves to nothing
 * (the renderer a later server-side build writes). Null when packageable.
 */
function serverIncompleteReason(
  root: string,
  server: DeclaredServer,
): string | null {
  if (!fs.existsSync(path.resolve(root, server.entrypoint))) {
    return `entrypoint ${server.entrypoint} does not exist yet`;
  }
  const unresolved = findUnresolvedLocalImports(root, server.entrypoint);
  if (unresolved.length === 0) return null;
  const shown = unresolved
    .slice(0, 3)
    .map(({ specifier, importer }) => `${specifier} (imported by ${importer})`)
    .join(", ");
  return `statically imports files that do not exist: ${shown}${unresolved.length > 3 ? ` and ${unresolved.length - 3} more` : ""}`;
}

function normalizeEntryPath(value: string): string {
  return path.posix
    .normalize(value.split(path.sep).join("/"))
    .replace(/^\.\//, "");
}

function producerDirectoryFor(
  state: ServerAssetsState,
  wanted: ReadonlySet<string>,
): string | undefined {
  let found: string | undefined;
  let foundRecency = -1;
  for (const producer of Object.values(state.producers)) {
    const emits = producer.builtEntries.some((file) =>
      wanted.has(normalizeEntryPath(file)),
    );
    if (!emits) continue;
    const recency = producer.lastRefresh;
    if (recency >= foundRecency) {
      found = producer.workingDirectory;
      foundRecency = recency;
    }
  }
  return found;
}

/**
 * The invocation directory of the build that produced the packaged server's
 * entry: the compute must start where that build ran, whatever directory a
 * later client pass or an ancillary server environment runs from. Matches
 * the declared entrypoint and the entry the generated wrapper fronts against
 * each producer's built entries, preferring the most recently refreshed
 * match. Falls back to the state's own `workingDirectory`, and is undefined
 * when neither records one.
 */
function packagedEntryWorkingDirectory(
  state: ServerAssetsState | null,
  server: { entrypoint: string } | null,
): string | undefined {
  if (!state) return undefined;
  const wanted = new Set<string>();
  if (server) wanted.add(normalizeEntryPath(server.entrypoint));
  if (state.ssrServer) {
    const wrapperDir = path.posix.dirname(
      normalizeEntryPath(state.ssrServer.entrypoint),
    );
    wanted.add(
      normalizeEntryPath(path.posix.join(wrapperDir, state.ssrServer.entry)),
    );
  }
  return producerDirectoryFor(state, wanted) ?? state.workingDirectory;
}

/**
 * The working directory of the build that produced the multiplexed API's own
 * entry, which can differ from the page renderer's: the API child starts
 * where its compiled entry's build ran. Only a producer that built the entry
 * supplies one. A source-only API (a declared entrypoint no Vite build
 * produced) gets no directory of its own, so the child inherits the
 * compute's, which is pinned to the page entry's producer and therefore
 * stable. A fallback to the state's shared `workingDirectory` here would
 * change with whichever unrelated server environment rebuilt last.
 */
function multiplexedApiWorkingDirectory(
  state: ServerAssetsState | null,
  apiEntrypoint: string,
): string | undefined {
  if (!state) return undefined;
  return producerDirectoryFor(
    state,
    new Set([normalizeEntryPath(apiEntrypoint)]),
  );
}

/**
 * The contributor condition sets behind one packaging union, for the trace's
 * grouped coverage past the enumeration limit: the calling build's own
 * resolution, the client's recorded slot, and each producer's declaration.
 */
function packagingConditionGroups(
  own: readonly string[],
  client: readonly string[] | undefined,
  producers: Record<string, { conditions: string[] }> | undefined,
): string[][] {
  const groups = [
    own,
    client,
    ...Object.values(producers ?? {}).map((producer) => producer.conditions),
  ];
  return groups
    .filter(
      (group): group is readonly string[] =>
        Array.isArray(group) && group.length > 0,
    )
    .map((group) => [...group]);
}

function collectServerAssets(
  context: unknown,
  config: ResolvedConfig,
  root: string,
  options: { dir?: string; assetFileNames?: unknown },
  bundle: Record<
    string,
    { type: "chunk" | "asset"; fileName: string; immutable?: boolean }
  >,
  workerEvidence: WorkerEvidence,
  evidence: UrlAssetEvidence,
): ServerEmittedAssets | null {
  const build =
    (
      context as {
        environment?: {
          config?: {
            build?: {
              outDir: string;
              manifest?: boolean | string;
              ssrManifest?: boolean | string;
            };
          };
        };
      }
    ).environment?.config?.build ?? config.build;
  // The same exclusions the client copy applies: bundler metadata is not a
  // deployable asset, whichever build emitted it.
  const metadata = new Set([
    ...metadataFiles(build).map((file) => file.split(path.sep).join("/")),
  ]);
  const files = Object.values(bundle)
    .filter(
      (item) =>
        item.type === "asset" &&
        // Built html is a page template, not a served asset, except an html
        // file this build references as a URL (`./terms.html?url`, from any
        // source location): the bundle records the reference, and the URL it
        // produced must serve.
        (!item.fileName.endsWith(".html") || isUrlAssetHtml(item, evidence)) &&
        !item.fileName.startsWith(".vite/") &&
        !metadata.has(item.fileName),
    )
    .map((item) => item.fileName);
  if (files.length === 0) return null;
  const hashed = new Set<string>();
  collectImmutableFiles(options, bundle, hashed);
  collectWorkerHashedFiles(bundle, workerEvidence, hashed);
  const dir = serverOutputDir(context, config, options);
  const environmentBase = (
    context as { environment?: { config?: { base?: string } } }
  ).environment?.config?.base;
  return {
    // Project-relative, so the record still names this project's output after
    // the tree is moved or copied to another working directory.
    dir: path.relative(root, dir).split(path.sep).join("/") || ".",
    files,
    immutable: files.filter((file) => hashed.has(file)),
    // The build's own public base: the file's deployed URL is base + name,
    // so a renderer under `/render/` and a client under `/shop/` never
    // alias, whichever build performs the copy.
    base: publicBase(environmentBase ?? config.base),
  };
}

/**
 * The extra Node resolution conditions the deployed server runs under, from
 * Vite's own declaration of its SSR externals' runtime
 * (`ssr.resolve.externalConditions`): the packager traces conditional
 * `exports`/`imports` branches the way that runtime resolves them.
 */
function ssrRuntimeConditions(
  config: ResolvedConfig,
  environment?: string,
): string[] {
  // A named server environment carries its own resolved
  // `resolve.externalConditions`. The top-level `ssr.resolve` spelling is the
  // fallback for configs resolved without environment records.
  const environments = (
    config as {
      environments?: Record<
        string,
        { resolve?: { externalConditions?: unknown } }
      >;
    }
  ).environments;
  const fromEnvironment = environment
    ? environments?.[environment]?.resolve?.externalConditions
    : undefined;
  const topLevel = (
    config as {
      ssr?: { resolve?: { externalConditions?: unknown } };
    }
  ).ssr?.resolve?.externalConditions;
  // The environment's own resolved declaration is the whole truth when it
  // carries one: Vite resolves a named environment that overrides
  // `resolve.externalConditions` to exactly that set, and padding it with the
  // top-level declaration would record a condition set no runtime launch
  // matches. Past five extras, the padded group omits the branches the real
  // sets select. Only an environment whose resolution declares nothing
  // beyond the structural defaults falls back to the top-level spelling,
  // because some Vite majors resolve environment defaults without merging
  // it.
  const environmentDeclared = Array.isArray(fromEnvironment)
    ? fromEnvironment
    : [];
  const declared = declaredBeyondDefaults(environmentDeclared, config).length
    ? environmentDeclared
    : [...environmentDeclared, ...(Array.isArray(topLevel) ? topLevel : [])];
  return declaredBeyondDefaults(declared, config);
}

/**
 * The conditions in one declaration beyond the runtime's structural defaults,
 * with Vite's mode selector expanded to the build's own mode condition. Vite
 * resolves `externalConditions` to `["node"]` (plus `module-sync` on some
 * majors) when nothing was declared, and those defaults never count as a
 * declaration.
 */
function declaredBeyondDefaults(
  declared: readonly unknown[],
  config: ResolvedConfig,
): string[] {
  return [
    ...new Set(
      declared
        .filter((value): value is string => typeof value === "string")
        .map((condition) =>
          condition === "development|production"
            ? config.isProduction
              ? "production"
              : "development"
            : condition,
        )
        .filter(
          (condition) =>
            ![
              "node",
              "node-addons",
              "import",
              "require",
              "default",
              // Structural resolver defaults, handled by the trace itself.
              "module-sync",
            ].includes(condition),
        ),
    ),
  ];
}

/**
 * The normalized absolute public base: "/" for relative or empty bases, and
 * for an absolute or scheme-relative CDN base, the URL's pathname (the path
 * the origin serves), as the client emit normalizes its own base.
 */
function publicBase(raw: string | undefined): string {
  if (raw === undefined || raw === "") return "/";
  return normalizeBase(raw);
}

/**
 * The client's own resolved appType, for a retained plan that cannot
 * identify the routing contract (no rewrites and no html, as from a client
 * that built no html yet). A function config may give the refreshing
 * renderer invocation a different appType than the client build that owns
 * routing, so the user config is resolved through Vite's full pipeline as a
 * client build resolves it (`isSsrBuild: false`), including plugin `config`
 * hooks and the implicit `spa` default, which a raw config read misses.
 * Falls back to this invocation's value without a config file or when the
 * resolution fails.
 */
async function clientResolvedAppType(config: ResolvedConfig): Promise<AppType> {
  const own = (config.appType ?? "spa") as AppType;
  if (!config.configFile) return own;
  try {
    const { resolveConfig } = await import("vite");
    // The default build mode, not this invocation's: the refresh runs under
    // the renderer's mode, which is the wrong side of a mode-split appType.
    // `vite build` without `--mode` is production, the client default.
    const resolved = await resolveConfig(
      {
        root: config.root,
        configFile: config.configFile,
        logLevel: "silent",
      },
      "build",
      "production",
      "production",
    );
    const appType = (resolved as { appType?: unknown }).appType;
    if (appType === "spa" || appType === "mpa" || appType === "custom") {
      return appType;
    }
  } catch {
    // The client's own build resolves this same file. Failing here only
    // loses the refinement.
  }
  return own;
}

/**
 * Everything one build cycle knows about which emitted files are URL
 * resources: the bundle's own per-chunk referenced-asset record, the module
 * graph's `?url` ids as a fallback, and the inner worker builds' references
 * (the outer bundle re-emits worker assets with the metadata stripped).
 */
interface UrlAssetEvidence {
  /** Vite's per-chunk record. It can linger across watch rebuilds on Vite 8. */
  imported: Set<string> | null;
  /** Rollup's per-render `referencedFiles`: always current. */
  rollup: Set<string>;
  urlSources: Set<string> | null;
  /** Worker-referenced assets whose owning worker is still in use. */
  workerActive: ReadonlySet<string>;
  /** Whether any current output's text carries the file's URL this cycle. */
  mentionedInCode: (fileName: string) => boolean;
  /**
   * Emitted names a rendered module references through a bundler-minted
   * reference id in this render: the names the engine resolved through
   * `resolveFileUrl`, `import.meta.ROLLUP_FILE_URL_<ref>` references in the
   * module's final transformed code, and `__VITE_ASSET__<ref>__` placeholders
   * still visible in per-chunk module code. Reference ids resolve through
   * `getFileName`, so only a reference the bundler itself issued can name a
   * file. This is the exact consumer-to-output relation, per render, on every
   * bundler.
   */
  referencedNames: ReadonlySet<string>;
  /**
   * Whether a `?url` module this render consumed (rendered with its exports
   * intact) both names one of the asset's sources and resolves to this output
   * file, by placeholder reference or by its rendered code carrying the final
   * URL. Pairing by output name keeps a template that merely shares the
   * download's source file from borrowing its route, while a switched source
   * keeps its stable output name routed. Falls back to source-only matching
   * when the bundle exposes no per-chunk module records.
   */
  urlModuleConsumes: (
    fileName: string,
    originals: readonly string[],
  ) => boolean;
  /**
   * Whether a rendered module's final code computes the file's URL with
   * `new URL("<url>", …)` and `import.meta.url` in the base: a runtime URL
   * resolution against the module base is consumption whoever wrote it, and
   * on bundlers that inline final URLs into module code it is the only trace
   * a `new URL` asset import leaves. A bare navigation string in rendered
   * code is not consumption.
   */
  newUrlMention: (fileName: string) => boolean;
  /**
   * Whether an emitted html or css asset references the file's URL in a
   * position the browser fetches: a markup reference (`<link href>`, an
   * inline style) or a stylesheet `url()`. Vite's pipeline rewrites these
   * references in place, with no module record.
   */
  mentionedInMarkup: (fileName: string) => boolean;
  /**
   * Whether `experimental.renderBuiltUrl` was handed this name during this
   * render from a live host: an outer output, or a worker that is itself in
   * use. A call observed while building a worker the final app eliminated
   * does not count.
   */
  builtUrlLive: (fileName: string) => boolean;
}

/**
 * The spellings a build output can write for an emitted file's URL, resolved
 * from the mentioning file: the base-joined absolute path, and the path
 * relative to the mentioning file's directory (Vite emits the bare sibling
 * name for a resource beside its consumer). Each comes raw, fully encoded
 * (`encodeURI` with `#`/`?` escaped, Vite's absolute-base spelling) and with
 * only `%` escaped (Vite's relative-base `new URL` spelling). Every match is
 * boundary-checked by the caller, so a longer URL that merely contains a
 * spelling (`/archive/docs/help.html`, `/docs/help.html.pdf`) does not count.
 */
function urlSpellings(
  fileName: string,
  fromDir: string,
  bases: readonly string[],
): Set<string> {
  const forms = (value: string): string[] => [
    value,
    encodeURI(value).replaceAll("#", "%23").replaceAll("?", "%3F"),
    value.replaceAll("%", "%25"),
  ];
  const spellings: string[] = [];
  for (const base of bases) spellings.push(...forms(base + fileName));
  const relative = path.posix.relative(fromDir, fileName);
  spellings.push(...forms(relative), ...forms("./" + relative));
  return new Set(spellings.filter((spelling) => spelling !== ""));
}

/** Characters that extend a URL path: a candidate bounded by one of these on
 *  either side is part of a longer URL, not a reference to the file. */
const URL_PATH_CHAR = /[A-Za-z0-9\-._~%/+]/;

function textMentionsUrl(text: string, candidate: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(candidate, from);
    if (at === -1) return false;
    const before = at === 0 ? "" : text[at - 1];
    const after =
      at + candidate.length >= text.length ? "" : text[at + candidate.length];
    if (
      (before === "" || !URL_PATH_CHAR.test(before)) &&
      (after === "" || !URL_PATH_CHAR.test(after))
    ) {
      return true;
    }
    from = at + 1;
  }
}

/**
 * The `ascii_only` spellings of one string: Terser escapes non-ASCII literal
 * characters as `\xe9` below 0x100 and `\u00e9` style above (surrogate
 * halves for astral code points). Empty when the string is already ASCII.
 */
function asciiEscapedForms(value: string): string[] {
  if (!/[^\x00-\x7f]/.test(value)) return [];
  const escaped = (wide: boolean) =>
    value.replace(/[^\x00-\x7f]/g, (ch) => {
      const code = ch.codePointAt(0) ?? 0;
      if (code > 0xffff) {
        return ch
          .split("")
          .map(
            (half) =>
              "\\u" + (half.codePointAt(0) ?? 0).toString(16).padStart(4, "0"),
          )
          .join("");
      }
      if (code <= 0xff && !wide) {
        return "\\x" + code.toString(16).padStart(2, "0");
      }
      return "\\u" + code.toString(16).padStart(4, "0");
    });
  return [escaped(false), escaped(true)];
}

/**
 * The decoded readings of one string literal, covering the spellings a
 * bundler or postprocessor writes for one name: `ascii_only` escapes
 * (`\xe9`/`é`) unescaped, `%25` runs collapsed and percent-encoding decoded.
 */
function literalDecodings(literal: string): string[] {
  const readings = new Set([literal]);
  if (literal.includes("\\x") || literal.includes("\\u")) {
    readings.add(
      literal.replace(
        /\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})/g,
        (_, twoHex: string | undefined, fourHex: string | undefined) =>
          String.fromCharCode(parseInt(twoHex ?? fourHex ?? "0", 16)),
      ),
    );
  }
  for (const reading of [...readings]) {
    if (!reading.includes("%")) continue;
    readings.add(reading.replaceAll("%25", "%"));
    try {
      readings.add(decodeURI(reading));
    } catch {
      // Not URI-shaped, so the raw reading stands.
    }
  }
  return [...readings];
}

/**
 * Whether one string literal names the given emitted file. The file's full
 * path must appear (raw, percent-encoded as Vite spells absolute-base URLs,
 * `%`-escaped as relative-base `new URL` strings, or `\u`-escaped as
 * Terser's `ascii_only` rewrites literals) at the literal's start, behind a
 * path separator, or behind a character that cannot extend a URL path, so a
 * diagnostic naming the same basename under another directory is no
 * reference. The bare basename counts only when the file sits in the
 * referencing chunk's own directory, the one place Vite spells a sibling
 * without its path. A relative spelling that resolves from the referencing
 * chunk's directory to the file also counts: a valid URL omits the
 * directories the two outputs share (`../docs/handbook.html` from
 * `assets/workers/`), and resolution gives it the full identity a stray
 * basename lacks.
 */
function literalReferencesFile(
  literal: string,
  file: string,
  ownerDir: string,
): boolean {
  for (const reading of literalDecodings(literal)) {
    const bare = reading.split(/[?#]/)[0];
    if (
      bare === "" ||
      bare.startsWith("/") ||
      !bare.includes("/") ||
      /^[a-zA-Z][\w+.-]*:/.test(bare)
    ) {
      continue;
    }
    if (path.posix.normalize(path.posix.join(ownerDir, bare)) === file) {
      return true;
    }
  }
  const fileDir = file.includes("/")
    ? file.slice(0, file.lastIndexOf("/"))
    : "";
  const base = file.includes("/")
    ? file.slice(file.lastIndexOf("/") + 1)
    : file;
  const spellings = new Set<string>();
  const addForms = (value: string) => {
    spellings.add(value);
    spellings.add(
      encodeURI(value).replaceAll("#", "%23").replaceAll("?", "%3F"),
    );
    spellings.add(value.replaceAll("%", "%25"));
  };
  addForms(file);
  if (base !== file && fileDir === ownerDir) addForms(base);
  for (const spelling of [...spellings]) {
    for (const form of asciiEscapedForms(spelling)) spellings.add(form);
  }
  for (const candidate of spellings) {
    let from = 0;
    for (;;) {
      const at = literal.indexOf(candidate, from);
      if (at === -1) break;
      from = at + 1;
      const before = at === 0 ? "" : literal[at - 1];
      const after =
        at + candidate.length >= literal.length
          ? ""
          : literal[at + candidate.length];
      if (before !== "" && before !== "/" && URL_PATH_CHAR.test(before)) {
        continue;
      }
      if (after !== "" && URL_PATH_CHAR.test(after)) continue;
      return true;
    }
  }
  return false;
}

type FileUrlObserver = (context: unknown, fileName: string) => void;
// Every adapter instance registers its recorder under the objects that
// identify its own build (the resolved config and the render's environment),
// and a resolution is delivered only to the instances of the build it
// happened in. Two independent builds overlapping in one process can emit
// the same fileName without trading ownership, and a user hook wrapped by
// one instance still feeds the fresh instance running the next build. The
// registry is weak, so a finished build's config, environments and recorder
// are released with the build itself, and a long-lived process accumulates
// nothing.
const fileUrlSinks = new WeakMap<object, Set<FileUrlObserver>>();
function registerFileUrlSink(key: unknown, sink: FileUrlObserver): void {
  if (key === null || typeof key !== "object") return;
  const sinks = fileUrlSinks.get(key) ?? new Set<FileUrlObserver>();
  sinks.add(sink);
  fileUrlSinks.set(key, sinks);
}
function broadcastFileUrl(context: unknown, fileName: string): void {
  const environment = (
    context as {
      environment?: { getTopLevelConfig?: () => unknown };
    }
  ).environment;
  const delivered = new Set<FileUrlObserver>();
  for (const key of [environment, environment?.getTopLevelConfig?.()]) {
    if (key === null || typeof key !== "object") continue;
    for (const sink of fileUrlSinks.get(key) ?? []) {
      if (delivered.has(sink)) continue;
      delivered.add(sink);
      sink(context, fileName);
    }
  }
}

const wrappedFileUrlHooks = new WeakSet<object>();
/**
 * Records every asset filename any plugin's `resolveFileUrl` hook is handed,
 * by wrapping each handler on the resolved config: the engine stops the hook
 * chain at the first non-null result, so a user plugin sorted ahead of the
 * observer would otherwise consume the resolution unseen. The wrapper
 * records and delegates, changing nothing about the answer. The deferring
 * observer still covers references no user hook answers.
 */
function recordFileUrlResolutions(config: ResolvedConfig): void {
  const plugins = (config.plugins ?? []) as unknown as {
    resolveFileUrl?: unknown;
  }[];
  for (const plugin of plugins) {
    const hook = plugin.resolveFileUrl;
    if (!hook) continue;
    const shaped =
      typeof hook === "function" ? null : (hook as { handler?: unknown });
    const handler = (shaped ? shaped.handler : hook) as
      | ((this: unknown, reference: { fileName?: string }) => unknown)
      | undefined;
    if (typeof handler !== "function" || wrappedFileUrlHooks.has(handler)) {
      continue;
    }
    const wrapped = function (
      this: unknown,
      reference: { fileName?: string },
    ): unknown {
      if (typeof reference?.fileName === "string") {
        broadcastFileUrl(this, reference.fileName);
      }
      return handler.call(this, reference);
    };
    wrappedFileUrlHooks.add(wrapped);
    wrappedFileUrlHooks.add(handler);
    try {
      if (shaped) {
        (shaped as { handler: unknown }).handler = wrapped;
      } else {
        (plugin as { resolveFileUrl: unknown }).resolveFileUrl = wrapped;
      }
    } catch {
      // A frozen plugin keeps its own hook. The deferring observer still
      // sees the chain when nothing answers ahead of it.
    }
  }
}

const wrappedBuiltUrlCallbacks = new WeakSet<object>();
/**
 * Records every asset filename `experimental.renderBuiltUrl` is handed, by
 * wrapping the user's callback on the resolved config: the callback runs per
 * render, so the record is as current as Rollup's own references. It is also
 * the only evidence left when the callback computes the URL at runtime. Only
 * a config that declares the callback is touched.
 */
function recordBuiltUrlAssets(
  config: ResolvedConfig,
  into: Map<string, Set<string>>,
): void {
  const experimental = (
    config as {
      experimental?: {
        renderBuiltUrl?: (filename: string, context: unknown) => unknown;
      };
    }
  ).experimental;
  const original = experimental?.renderBuiltUrl;
  if (!experimental || typeof original !== "function") return;
  if (wrappedBuiltUrlCallbacks.has(original)) return;
  const wrapped = function (
    this: unknown,
    filename: string,
    context: unknown,
  ): unknown {
    const details = context as { type?: string; hostId?: unknown } | undefined;
    if (details?.type === "asset") {
      const hosts = into.get(filename) ?? new Set<string>();
      if (typeof details.hostId === "string") hosts.add(details.hostId);
      into.set(filename, hosts);
    }
    return original.call(this, filename, context);
  };
  wrappedBuiltUrlCallbacks.add(wrapped);
  experimental.renderBuiltUrl = wrapped;
}

/**
 * A regex for a host id Vite handed `renderBuiltUrl`: output names can carry
 * an unresolved hash placeholder (`index-!~{000}~.js`) at callback time.
 */
function hostIdPattern(hostId: string): RegExp {
  const parts = hostId.split(/!~\{[^}]*\}~/).map(escapeRegex);
  return new RegExp(`^${parts.join("[^/]*")}$`);
}

/**
 * The absolute URL prefixes emitted text can join a file name onto: the raw
 * base when it is absolute or a full URL, and the pathname the origin serves
 * when that differs. A relative base emits no absolute spellings.
 */
function urlBases(rawBase: string | undefined): string[] {
  const raw = rawBase ?? "/";
  const bases = new Set<string>();
  if (raw.startsWith("/") || /^(https?:)?\/\//.test(raw)) {
    bases.add(raw.endsWith("/") ? raw : `${raw}/`);
    bases.add(publicBase(raw));
  }
  return [...bases];
}

/**
 * Vite's own ESTree parser (`parseAst`, present on every supported major),
 * read through the namespace so a build without it degrades to the
 * no-analysis verdict instead of failing to load.
 */
function estreeParser(): ((code: string) => unknown) | null {
  const candidate = (viteModule as { parseAst?: unknown }).parseAst;
  return typeof candidate === "function"
    ? (candidate as (code: string) => unknown)
    : null;
}

interface UrlEvidenceOptions {
  root: string;
  rawBase: string | undefined;
  /** Whether the build is a production build (`import.meta.env` folding). */
  isProduction: boolean;
  /** The bundled Rolldown version, or undefined on Rollup engines. */
  rolldownVersion: string | undefined;
  /** Hosted names `experimental.renderBuiltUrl` was handed this render. */
  builtUrl: ReadonlyMap<string, ReadonlySet<string>>;
  /** Asset names the engine resolved through `resolveFileUrl` this render. */
  fileUrlNames: ReadonlySet<string>;
}

function collectUrlAssetEvidence(
  context: unknown,
  bundle: Record<string, unknown>,
  worker: WorkerUrlAssets,
  options: UrlEvidenceOptions,
): UrlAssetEvidence {
  const { imported, rollup } = referencedAssetNames(
    bundle as Parameters<typeof referencedAssetNames>[0],
  );
  const bases = urlBases(options.rawBase);
  // Every textual output that can carry an emitted URL, with the directory it
  // resolves relative spellings from: chunk code, plus html and css assets.
  // Markup (`<link>`, `<object>`, an inline style) and stylesheets reference
  // downloads that no chunk's code ever mentions.
  let sources:
    { fileName: string; dir: string; text: string; markup: boolean }[] | null =
    null;
  const textualSources = (): {
    fileName: string;
    dir: string;
    text: string;
    markup: boolean;
  }[] => {
    if (sources !== null) return sources;
    sources = [];
    for (const item of Object.values(bundle)) {
      const file = item as {
        type?: string;
        fileName?: string;
        code?: string;
        source?: unknown;
      };
      if (typeof file.fileName !== "string") continue;
      const dir = path.posix.dirname(file.fileName);
      if (file.type === "chunk" && typeof file.code === "string") {
        sources.push({
          fileName: file.fileName,
          dir: dir === "." ? "" : dir,
          text: file.code,
          markup: false,
        });
      } else if (
        file.type === "asset" &&
        /\.(html?|css)$/i.test(file.fileName)
      ) {
        const text =
          typeof file.source === "string"
            ? file.source
            : file.source instanceof Uint8Array
              ? Buffer.from(file.source).toString("utf8")
              : null;
        if (text !== null) {
          sources.push({
            fileName: file.fileName,
            dir: dir === "." ? "" : dir,
            text,
            markup: true,
          });
        }
      }
    }
    return sources;
  };
  const mentioned = new Map<string, boolean>();
  // A file's own text does not count as a reference to it: a page template's
  // canonical link names the page itself, not a download something
  // references.
  const mentionedInCode = (fileName: string): boolean => {
    const cached = mentioned.get(fileName);
    if (cached !== undefined) return cached;
    const found = textualSources().some((source) => {
      if (source.fileName === fileName) return false;
      for (const spelling of urlSpellings(fileName, source.dir, bases)) {
        if (textMentionsUrl(source.text, spelling)) return true;
      }
      return false;
    });
    mentioned.set(fileName, found);
    return found;
  };
  // One pass over the bundle's rendered modules (exports intact, or rendered
  // bytes where the engine reports no exports: the same per-render
  // discriminator the workers use, and stale graph entries do not render)
  // collects:
  //  - names resolved from bundler-minted reference ids, the exact
  //    consumer-to-output relation: `ROLLUP_FILE_URL` references read from
  //    the module's final post-transform code (`getModuleInfo(id).code`, so a
  //    producer registered after this plugin still counts) and
  //    `__VITE_ASSET__` placeholders still visible in module code, each
  //    through `getFileName`. A `ROLLUP_FILE_URL` reference counts only when
  //    it survives tree-shaking: a tree-shaken export's reference dies with
  //    the statement that carried it;
  //  - the `?url` modules themselves, with their rendered code, for pairing a
  //    pipeline asset to the output its consumer resolves to;
  //  - `new URL("<literal>", …)` arguments with `import.meta.url` in the base,
  //    from final module code: a runtime URL resolution is consumption, and
  //    on engines that inline final URLs it is the only trace a `new URL`
  //    asset import leaves.
  // Without per-chunk module records (a fabricated bundle), the module
  // graph's `?url` ids stand in.
  let sawModuleRecords = false;
  const liveUrlSources = new Set<string>();
  const sourceSpellings = (file: string): string[] => {
    const spellings = [file.split(path.sep).join("/")];
    const relative = path.relative(options.root, file);
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
      spellings.push(relative.split(path.sep).join("/"));
    }
    return spellings;
  };
  const getName = (ref: string): string | null => {
    const resolver = context as { getFileName?: (ref: string) => string };
    if (typeof resolver.getFileName !== "function") return null;
    try {
      return resolver.getFileName.call(context, ref);
    } catch {
      return null;
    }
  };
  const moduleInfoCode = (id: string): string | null => {
    const graph = context as {
      getModuleInfo?: (id: string) => { code?: string | null } | null;
    };
    if (typeof graph.getModuleInfo !== "function") return null;
    try {
      const info = graph.getModuleInfo.call(context, id);
      return typeof info?.code === "string" ? info.code : null;
    } catch {
      return null;
    }
  };
  // `ROLLUP_FILE_URL` reference ids in the module's final transformed code,
  // read from the module graph at evidence time: late producers (a plugin
  // registered after this one, a post-order transform, a load hook) are all
  // in by then, and the graph is this build's own, so parallel environments
  // sharing one plugin instance never see each other's modules.
  const finalCodeRefs = (id: string): string[] => {
    const code = moduleInfoCode(id);
    if (code === null || !code.includes("ROLLUP_FILE_URL_")) return [];
    return [...code.matchAll(/import\.meta\.ROLLUP_FILE_URL_([\w$]+)/g)].map(
      (match) => match[1],
    );
  };
  const referencedNames = new Set<string>();
  // The engine's own resolutions are per-render evidence: Rollup, and
  // Rolldown 1.2.1 and later, call `resolveFileUrl` for exactly the
  // references that survived tree-shaking into this output.
  for (const name of options.fileUrlNames) referencedNames.add(name);
  const refVerdicts = new Map<string, Set<string> | "all">();
  const urlModules: {
    sources: Set<string>;
    code: string | null;
    dir: string;
    names: Set<string>;
  }[] = [];
  const newUrlArguments: { dir: string; url: string }[] = [];
  for (const [chunkName, item] of Object.entries(bundle)) {
    const chunk = item as {
      type?: string;
      modules?: Record<
        string,
        | {
            renderedExports?: string[];
            renderedLength?: number;
            code?: string | null;
          }
        | undefined
      >;
    };
    if (chunk.type !== "chunk" || !chunk.modules) continue;
    sawModuleRecords = true;
    const chunkDir = path.posix.dirname(chunkName);
    const dir = chunkDir === "." ? "" : chunkDir;
    for (const [id, rendered] of Object.entries(chunk.modules)) {
      // Two grades of liveness: rendered code (an entry renders with no
      // exports at all) carries its references into the output, while a
      // `?url` module must keep its exports to show the app still imports
      // the URL. A tree-shaken one keeps an eager side effect but loses
      // them.
      const renderedBytes = (rendered?.renderedLength ?? 0) > 0;
      const used = rendered?.renderedExports
        ? rendered.renderedExports.length > 0
        : renderedBytes;
      if (!used && !renderedBytes) continue;
      const code = typeof rendered?.code === "string" ? rendered.code : null;
      const placeholderNames = new Set<string>();
      if (code !== null) {
        for (const match of code.matchAll(/__VITE_ASSET__([\w$]+)__/g)) {
          const name = getName(match[1]);
          if (name !== null) {
            placeholderNames.add(name);
            referencedNames.add(name);
          }
        }
        for (const match of code.matchAll(
          /new URL\(\s*(["'])((?:(?!\1)[^\n])*)\1\s*(?:,\s*([^)\n]*))?\)/g,
        )) {
          // Only a module-relative resolution (`import.meta.url` in the base)
          // is an asset fetch the bundler itself emits for `new URL` imports.
          // A location- or document-anchored URL is treated as navigation,
          // and a foreign-origin literal base never fetches this
          // deployment's file.
          const base = match[3] ?? "";
          if (!base.includes("import.meta.url")) continue;
          newUrlArguments.push({ dir, url: match[2] });
        }
      }
      for (const ref of finalCodeRefs(id)) {
        const name = getName(ref);
        if (name === null) continue;
        if (referencedNames.has(name)) continue;
        // When the engine resolved any reference this render, its resolution
        // set is complete (it resolves exactly the references it kept), so an
        // unresolved reference is dead however reachable its binding looks:
        // object properties and destructured halves tree-shake below binding
        // granularity. Only an engine that never calls `resolveFileUrl`
        // falls back to the reachability analysis (per declarator and
        // through export aliases, lexically scoped, with dead literal
        // branches pruned and an impure initializer counted as executed).
        // Neither path searches rendered text for the resolved URL: a valid
        // `resolveFileUrl` can compute it at runtime, spell it in segments
        // or percent-encode it, and an unrelated navigation string could
        // counterfeit it.
        if (options.fileUrlNames.size > 0) continue;
        let verdict = refVerdicts.get(id);
        if (verdict === undefined) {
          verdict = liveFileUrlReferences(
            moduleInfoCode(id) ?? "",
            rendered?.renderedExports ?? null,
            used || renderedBytes,
            estreeParser(),
            options.isProduction,
            engineShakingFor(options.rolldownVersion),
          );
          refVerdicts.set(id, verdict);
        }
        if (verdict !== "all" && !verdict.has(ref)) continue;
        referencedNames.add(name);
      }
      if (!used) continue;
      if (id.startsWith("\u0000")) continue;
      const queryAt = id.indexOf("?");
      if (queryAt === -1) continue;
      if (!new URLSearchParams(id.slice(queryAt + 1)).has("url")) continue;
      const spellings = sourceSpellings(id.slice(0, queryAt));
      for (const spelling of spellings) liveUrlSources.add(spelling);
      urlModules.push({
        sources: new Set(spellings),
        code,
        dir,
        names: placeholderNames,
      });
    }
  }
  if (!sawModuleRecords) {
    for (const source of urlImportedSources(context, options.root) ?? []) {
      liveUrlSources.add(source);
    }
  }
  const rootPosix = path.resolve(options.root).split(path.sep).join("/");
  const urlModuleConsumes = (
    fileName: string,
    originals: readonly string[],
  ): boolean => {
    // Originals are recorded root-relative (`../../shared/outside.html` for
    // a source outside the root), while module ids are absolute, so both
    // spellings are matched.
    const normalized = originals.flatMap((original) => {
      const posix = original.split(path.sep).join("/");
      return posix.startsWith("/")
        ? [posix]
        : [posix, path.posix.resolve(rootPosix, posix)];
    });
    if (!sawModuleRecords) {
      return normalized.some((original) => liveUrlSources.has(original));
    }
    return urlModules.some((urlModule) => {
      if (!normalized.some((original) => urlModule.sources.has(original))) {
        return false;
      }
      if (urlModule.names.has(fileName)) return true;
      // The engine inlined the final URL into module code instead of a
      // placeholder. Without module code at all, the source match stands.
      if (urlModule.code === null) return true;
      for (const spelling of urlSpellings(fileName, urlModule.dir, bases)) {
        if (textMentionsUrl(urlModule.code, spelling)) return true;
      }
      return false;
    });
  };
  const newUrlMention = (fileName: string): boolean =>
    newUrlArguments.some(({ dir, url }) =>
      urlSpellings(fileName, dir, bases).has(url),
    );
  // Markup matching is by the URL the browser selects. Each fetched
  // position's value, entity-decoded or CSS-unescaped by the tokenizers, is
  // resolved against its document's own URL (its <base> included) or its
  // stylesheet's URL, and only the resulting pathname identifies the
  // requested resource: a page named in another resource's query or
  // fragment was never requested, a dot-segmented or rebased relative URL
  // was, and `terms&amp;conditions.html` is `terms&conditions.html`. A
  // resolution that leaves the deployment's own origin does not count.
  const serveRoots = (bases.length > 0 ? bases : ["/"]).map((base) => {
    const absolute = /^[a-zA-Z][\w+.-]*:/.test(base)
      ? base
      : base.startsWith("//")
        ? `http:${base}`
        : `http://amplify.invalid${base}`;
    try {
      return new URL(absolute);
    } catch {
      return new URL("http://amplify.invalid/");
    }
  });
  const encodePath = (file: string): string =>
    file.split("/").map(encodeURIComponent).join("/");
  const decodedPath = (pathname: string): string =>
    pathname
      .split("/")
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join("/");
  const markupResolved = new Map<string, ReadonlySet<string>>();
  const resolvedFetches = (source: {
    fileName: string;
    text: string;
  }): ReadonlySet<string> => {
    const cached = markupResolved.get(source.fileName);
    if (cached !== undefined) return cached;
    const resolved = new Set<string>();
    const documentUrls = serveRoots.flatMap((root) => {
      try {
        return [new URL(encodePath(source.fileName), root)];
      } catch {
        return [];
      }
    });
    const add = (value: string, from: readonly URL[]) => {
      for (const base of from) {
        let url: URL;
        try {
          url = new URL(value, base);
        } catch {
          continue;
        }
        if (url.origin !== base.origin) continue;
        resolved.add(url.pathname);
        resolved.add(decodedPath(url.pathname));
      }
    };
    if (source.fileName.toLowerCase().endsWith(".css")) {
      for (const value of cssFetchedUrls(source.text, false)) {
        add(value, documentUrls);
      }
    } else {
      const positions = scanDocumentFetches(source.text);
      // Each fetch resolves through its own base chain: the document's base
      // for top-level elements, a srcdoc document's inherited-then-own bases
      // for embedded ones. A chain that leaves the origin makes the fetch
      // external on that root.
      const fold = (documentUrl: URL, bases: readonly string[]): URL[] => {
        let at = documentUrl;
        for (const base of bases) {
          try {
            const next = new URL(base, at);
            if (next.origin !== documentUrl.origin) return [];
            at = next;
          } catch {
            return [];
          }
        }
        return [at];
      };
      for (const entry of positions.urls) {
        add(
          entry.url,
          documentUrls.flatMap((documentUrl) => fold(documentUrl, entry.bases)),
        );
      }
      for (const block of positions.cssTexts) {
        const baseUrls = documentUrls.flatMap((documentUrl) =>
          fold(documentUrl, block.bases),
        );
        for (const value of cssFetchedUrls(block.text, block.inline)) {
          add(value, baseUrls);
        }
      }
    }
    markupResolved.set(source.fileName, resolved);
    return resolved;
  };
  const mentionedInMarkup = (fileName: string): boolean => {
    const targets = new Set<string>();
    for (const root of serveRoots) {
      try {
        const served = new URL(encodePath(fileName), root);
        targets.add(served.pathname);
        targets.add(decodedPath(served.pathname));
      } catch {
        // Unservable spelling. The other roots still identify it.
      }
    }
    return textualSources().some((source) => {
      if (!source.markup || source.fileName === fileName) return false;
      const resolved = resolvedFetches(source);
      if (resolved.size === 0) return false;
      for (const target of targets) {
        if (resolved.has(target)) return true;
      }
      return false;
    });
  };
  // A worker's references are live while the worker itself is still in use
  // this cycle, not merely re-emitted from the bundler's cache. Liveness
  // comes from a consumer: the outer output renders the worker's import
  // module with its exports intact (a tree-shaken worker keeps an eager side
  // effect but loses them), or a live worker consumes it the same way (a
  // worker spawning a `?worker` child). A `new URL` worker leaves no module
  // anywhere, so it is live when one of its emitted files is current, still
  // contains this record's code, and is referenced per-render, named in a
  // current output's or a live worker's own text, handed to `renderBuiltUrl`
  // from a live host, or present under a metadata-less bundler. A twin at a
  // shared fixed entry name never vouches for another worker, and a license
  // footer appended by a later hook keeps the association. Activation
  // iterates to a fixed point over assets, consumed children and live worker
  // text alike.
  const workerActive = new Set<string>();
  const liveSources = consumedWorkerSources(
    bundle as Parameters<typeof consumedWorkerSources>[0],
  );
  const liveTexts: { dir: string; text: string }[] = [];
  const emittedText = new Map<string, string | null>();
  const textOf = (name: string): string | null => {
    const cached = emittedText.get(name);
    if (cached !== undefined) return cached;
    const item = bundle[name] as
      { type?: string; code?: string; source?: unknown } | undefined;
    let text: string | null = null;
    if (item?.type === "chunk" && typeof item.code === "string") {
      text = item.code;
    } else {
      const source = (item as { source?: unknown } | undefined)?.source;
      if (typeof source === "string") text = source;
      else if (source instanceof Uint8Array) {
        text = Buffer.from(source).toString("utf8");
      }
    }
    emittedText.set(name, text);
    return text;
  };
  const fingerprints = new Map<string, string[]>();
  // The string literals of a recorded owner's code that reference the
  // record's own assets or its sibling chunks (a lazy helper the entry
  // imports): the load-bearing invariants a byte-rewriting postprocessor (a
  // Terser pass over the inner chunks or the re-emitted outer asset) cannot
  // drop while the worker still works. Identifiers rename, whitespace
  // collapses, and unrelated literals carry no identity, for example a
  // console diagnostic that `drop_console` removes, even one sharing a
  // document's basename under another directory. The real references still
  // tell fixed-name twins apart.
  const ownerFingerprint = (
    record: WorkerUrlRecord,
    owner: string,
    recorded: string,
  ): string[] => {
    const key = owner + "\u0000" + recorded;
    const cached = fingerprints.get(key);
    if (cached !== undefined) return cached;
    const ownerDir = owner.includes("/")
      ? owner.slice(0, owner.lastIndexOf("/"))
      : "";
    const targets = [...record.assets, ...record.owners].filter(
      (target) => target !== owner,
    );
    const literals = new Set<string>();
    for (const match of recorded.matchAll(
      /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g,
    )) {
      const value = match[2];
      if (value.length === 0 || value.length > 300) continue;
      if (
        targets.some((target) => literalReferencesFile(value, target, ownerDir))
      ) {
        literals.add(value);
      }
    }
    const result = [...literals];
    fingerprints.set(key, result);
    return result;
  };
  const ownerCurrent = (record: WorkerUrlRecord, owner: string): boolean => {
    if (!(owner in bundle)) return false;
    const recorded = record.ownerCode.get(owner);
    if (recorded === undefined) return true;
    const emitted = textOf(owner);
    if (emitted === null) return false;
    if (emitted.includes(recorded)) return true;
    const literals = ownerFingerprint(record, owner, recorded);
    return (
      literals.length > 0 &&
      literals.every(
        (literal) =>
          emitted.includes(literal) ||
          // A postprocessor may re-spell the surviving literal itself
          // (`ascii_only` escapes a non-ASCII name).
          asciiEscapedForms(literal).some((form) => emitted.includes(form)),
      )
    );
  };
  const mentionedInLiveWorkerText = (owner: string): boolean =>
    liveTexts.some((entry) => {
      for (const spelling of urlSpellings(owner, entry.dir, bases)) {
        if (textMentionsUrl(entry.text, spelling)) return true;
      }
      return false;
    });
  // A `renderBuiltUrl` observation counts only from a live host: an outer
  // output (host names can carry unresolved hash placeholders at callback
  // time), or a worker file whose record is itself activated.
  const activated = new Set<WorkerUrlRecord>();
  const ownerNames = new Set<string>();
  for (const record of worker.values()) {
    for (const owner of record.owners) ownerNames.add(owner);
  }
  const hostLive = (hostId: string): boolean => {
    const pattern = hostIdPattern(hostId);
    const owning = [...worker.values()].filter((record) =>
      [...record.owners].some((owner) => pattern.test(owner)),
    );
    if (owning.length === 0) return true;
    if (owning.some((record) => activated.has(record))) return true;
    for (const [name, item] of Object.entries(bundle)) {
      const chunk = item as { type?: string };
      if (chunk.type !== "chunk") continue;
      if (!ownerNames.has(name) && pattern.test(name)) return true;
    }
    return false;
  };
  const builtUrlLive = (fileName: string): boolean => {
    const hosts = options.builtUrl.get(fileName);
    if (!hosts) return false;
    return [...hosts].some((host) => hostLive(host));
  };
  // Witnessed on entry owners only: liveness flows from the worker's entry
  // toward its imports. A lazy helper chunk two workers share is named by
  // whichever worker is live, so a witness on a non-entry owner would let
  // one live worker activate every record containing the shared chunk.
  // `ownerCurrent` still guards every owner it is asked about.
  const recordLive = (record: WorkerUrlRecord): boolean =>
    [...record.sources].some((source) => liveSources.has(source)) ||
    [...record.entryOwners].some(
      (owner) =>
        ownerCurrent(record, owner) &&
        (rollup.has(owner) ||
          workerActive.has(owner) ||
          mentionedInCode(owner) ||
          builtUrlLive(owner) ||
          mentionedInLiveWorkerText(owner) ||
          imported === null),
    );
  let grew = true;
  while (grew) {
    grew = false;
    for (const record of worker.values()) {
      if (activated.has(record)) continue;
      if (recordLive(record)) {
        activated.add(record);
        for (const asset of record.assets) workerActive.add(asset);
        for (const source of record.consumes) liveSources.add(source);
        liveTexts.push(...record.texts);
        grew = true;
      }
    }
  }

  return {
    imported,
    rollup,
    urlSources: urlImportedSources(context, options.root),
    workerActive,
    mentionedInCode,
    referencedNames,
    urlModuleConsumes,
    newUrlMention,
    mentionedInMarkup,
    builtUrlLive,
  };
}

/**
 * The source modules this build imported as URLs (`?url`), read from the
 * bundler's module graph: root-relative POSIX plus the absolute spelling.
 * Null when the bundler exposes no module ids, and the caller then falls
 * back to the emitted asset's own records.
 */
function urlImportedSources(
  context: unknown,
  root: string,
): Set<string> | null {
  const graph = context as { getModuleIds?: () => Iterable<string> };
  if (typeof graph.getModuleIds !== "function") return null;
  const sources = new Set<string>();
  for (const id of graph.getModuleIds()) {
    if (typeof id !== "string" || id.startsWith("\u0000")) continue;
    const queryAt = id.indexOf("?");
    if (queryAt === -1) continue;
    if (!new URLSearchParams(id.slice(queryAt + 1)).has("url")) continue;
    const file = id.slice(0, queryAt);
    sources.add(file.split(path.sep).join("/"));
    const relative = path.relative(root, file);
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
      sources.add(relative.split(path.sep).join("/"));
    }
  }
  return sources;
}

/**
 * Whether an html asset is one this build references as a URL (a `?url`
 * import, a `new URL(..., import.meta.url)`, a glob URL import, from any
 * source location) rather than a built page or a plugin-emitted template.
 * The two are told apart by the bundle's own per-chunk referenced-asset
 * record, keyed by the emitted file name: ownership is per output file, so a
 * template that merely shares a URL asset's source never borrows its
 * routing, and a resource a worker references is recognized through the
 * inner build's record. Without that metadata, the module graph's `?url`
 * ids decide, and without those, the recorded-name shape: a page entry's
 * original id is the absolute input path, while an emitted URL asset
 * records a relative source.
 */
function isUrlAssetHtml(item: unknown, evidence: UrlAssetEvidence): boolean {
  const asset = item as {
    type?: string;
    fileName?: string;
    names?: string[];
    originalFileNames?: string[];
    source?: unknown;
  };
  if (asset.type !== "asset" || !asset.fileName?.endsWith(".html")) {
    return false;
  }
  const fileName = asset.fileName;
  // A worker's reference counts while the worker itself still ships. A
  // worker that left the build takes its references with it.
  if (evidence.workerActive.has(fileName)) return true;
  // Rollup's own per-render record is regenerated every build and needs no
  // source provenance: a plugin emitting a real download and referencing it
  // through ROLLUP_FILE_URL earns its static route.
  if (evidence.rollup.has(fileName)) return true;
  // A rendered module resolves a bundler-minted reference id to this exact
  // name in this render: a `ROLLUP_FILE_URL` reference from any module, real
  // or generated, or a still-visible `__VITE_ASSET__` placeholder. The
  // engines that expose no per-render `referencedFiles` still resolve the
  // reference through `getFileName`, so this carries the same authority.
  if (evidence.referencedNames.has(fileName)) return true;
  const originals = asset.originalFileNames ?? [];
  if (evidence.imported !== null) {
    // Vite's per-chunk record can linger across watch rebuilds on Vite 8, so
    // membership alone says nothing about the current render. Every arm
    // below pairs it with a witness from this render's output. What no arm
    // claims belongs to the page renderer: an emitted label, a shared source
    // file, or a navigation string cannot say which output a live module
    // consumes.
    if (!evidence.imported.has(fileName)) return false;
    // `renderBuiltUrl` ran for this name during this render, from a host the
    // final app ships: as current as Rollup's own references, and the only
    // evidence a runtime-computed URL leaves on a rebuild.
    if (evidence.builtUrlLive(fileName)) return true;
    // A `?url` module this render consumed names the asset's source and
    // resolves to this output file: a switched source keeps its stable route,
    // a removed import releases it, and a template that merely shares the
    // download's source never borrows it.
    if (evidence.urlModuleConsumes(fileName, originals)) return true;
    // A rendered module resolves this URL against its own `import.meta.url`.
    // That is the shape the bundler itself emits for `new URL` asset
    // imports, and a genuine fetch whoever wrote it, however a postprocessor
    // changed the file's bytes.
    if (evidence.newUrlMention(fileName)) return true;
    // Markup and stylesheets reference downloads no module ever names. Only
    // positions the browser fetches count (a subresource attribute or a CSS
    // `url()`), so page metadata (a canonical link, a data attribute, a
    // copied string) never revives a template, and a transformed download
    // keeps its route.
    return evidence.mentionedInMarkup(fileName);
  }
  if (evidence.urlSources !== null) {
    const sources = evidence.urlSources;
    return originals.some((original) =>
      sources.has(original.split(path.sep).join("/")),
    );
  }
  return (
    originals.length > 0 &&
    originals.every((original) => !path.isAbsolute(original))
  );
}

/**
 * The identity string a producer records for one entry chunk. Real files are
 * root-relative POSIX paths (deleting the file later retires the producer).
 * Everything a plugin supplies without a backing file gets the `\0` virtual
 * prefix, with any project-local absolute path relativized so the identity
 * survives moving the checkout.
 */
function recordedEntryId(
  root: string,
  id: string | null | undefined,
  chunkName: string | undefined,
): string {
  if (id === null || id === undefined) return `\u0000entry:${chunkName ?? ""}`;
  const bare = id.replace(/^\u0000+/, "");
  const file = path.resolve(root, bare.split(/[?#]/)[0]);
  const fileBacked = !id.startsWith("\u0000") && fs.existsSync(file);
  const relativize = (value: string) => {
    if (!path.isAbsolute(value)) return value.split(path.sep).join("/");
    const relative = path.relative(root, value);
    // `../` spellings are kept: a workspace sibling's entry stays one
    // identity when the whole checkout moves. Only a cross-drive path (no
    // relative form) stays absolute.
    return (path.isAbsolute(relative) ? value : relative)
      .split(path.sep)
      .join("/");
  };
  if (fileBacked) return relativize(id);
  return `\u0000${relativize(bare)}`;
}

/** Where a server build's output landed (an `output.dir` override included). */
function serverOutputDir(
  context: unknown,
  config: ResolvedConfig,
  options: { dir?: string },
): string {
  const build =
    (context as { environment?: { config?: { build?: { outDir: string } } } })
      .environment?.config?.build ?? config.build;
  return options.dir
    ? path.resolve(options.dir)
    : path.resolve(config.root, build.outDir);
}

// Sentinel comments mark where the shell's own (empty) content sits, so the
// transform's additions split into their four insertion targets: tags
// injected before a sentinel are prepends, after it appends.
const HEAD_SENTINEL = "<!--__amplify-head__-->";
const BODY_SENTINEL = "<!--__amplify-body__-->";
const DEV_HTML_SHELL = `<!doctype html><html><head>${HEAD_SENTINEL}</head><body>${BODY_SENTINEL}</body></html>`;

/**
 * The HTML Vite's dev transform injects (the Vite client, framework
 * preambles), extracted per response from a probe shell so it can be spliced
 * into a streamed handler response without buffering or re-encoding it.
 */
async function devHtmlSnippet(
  server: {
    transformIndexHtml(url: string, html: string): Promise<string>;
  },
  url: string,
): Promise<HtmlInjection> {
  const transformed = await server.transformIndexHtml(url, DEV_HTML_SHELL);
  const [headPrepend, head] = splitAt(
    between(transformed, "<head>", "</head>"),
    HEAD_SENTINEL,
  );
  const [bodyPrepend, body] = splitAt(
    between(transformed, "<body>", "</body>"),
    BODY_SENTINEL,
  );
  return { headPrepend, head, bodyPrepend, body };
}

/** Splits around the sentinel. A transform that removed the sentinel leaves
 *  everything at the append position. */
function splitAt(markup: string, sentinel: string): [string, string] {
  const at = markup.indexOf(sentinel);
  if (at === -1) return ["", markup];
  return [markup.slice(0, at), markup.slice(at + sentinel.length)];
}

function between(html: string, open: string, close: string): string {
  const start = html.indexOf(open);
  const end = html.indexOf(close);
  if (start === -1 || end === -1 || end < start + open.length) return "";
  return html.slice(start + open.length, end);
}

interface PackagedDeployment {
  routes: Parameters<typeof routesToCompute>[0];
  compute: { name: string; entrypoint: string; cwd: string } | null;
}

/** The built deployment, as preview must serve it. Null when never built. */
function readDeployment(projectRoot: string): PackagedDeployment | null {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(projectRoot, ".amplify", "deployment-manifest.json"),
        "utf8",
      ),
    );
    if (!Array.isArray(manifest.routes)) return null;
    const entries = Object.entries(manifest.compute ?? {}) as Array<
      [string, { directory?: string; entrypoint?: string }]
    >;
    let compute: PackagedDeployment["compute"] = null;
    for (const [name, value] of entries) {
      if (!value?.directory || !value.entrypoint) continue;
      const cwd = path.join(projectRoot, ".amplify", value.directory);
      const entrypoint = path.join(cwd, value.entrypoint);
      if (fs.existsSync(entrypoint)) {
        compute = { name: `servers.${name}`, entrypoint, cwd };
        break;
      }
    }
    return { routes: manifest.routes, compute };
  } catch {
    return null;
  }
}

/**
 * Preview's approximation when no manifest exists yet (nothing was built):
 * declared prefixes go to the server. With a root route, so does everything
 * that is not a real file of the build output under the configured base.
 */
function declaredRoutesDecision(
  config: ResolvedConfig,
  server: DeclaredServer,
): (url: string) => boolean {
  const prefixes: RegExp[] = [];
  let root = false;
  for (const declared of server.routes) {
    const prefix = declared.replace(/\/+$/, "");
    if (prefix === "") root = true;
    else prefixes.push(new RegExp(`^${escapeRegex(prefix)}(?:/|$)`));
  }
  const base = normalizeBase(config.base ?? "/");
  const outDir = path.resolve(config.root, config.build.outDir);
  return (url) => {
    const rawPath = url.split("?")[0];
    if (prefixes.some((regex) => regex.test(rawPath))) return true;
    if (!root) return false;
    let pathname = rawPath;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      // keep the raw spelling
    }
    const decodedBase = decodePercentRuns(base);
    if (pathname.startsWith(decodedBase)) {
      pathname = `/${pathname.slice(decodedBase.length)}`;
    }
    const candidate = path.join(outDir, pathname);
    if (path.relative(outDir, candidate).startsWith("..")) return true;
    try {
      return !fs.statSync(candidate).isFile();
    } catch {
      return true;
    }
  };
}

/**
 * The directory whose files become the deployment: the configured outDir when
 * the bundler wrote there, otherwise where it actually wrote (an `output.dir`
 * override). Several distinct output directories cannot all deploy. The
 * configured one wins, or failing that the last one written, and a warning
 * names the leftovers.
 */
function pickOutDir(
  writtenDirs: ReadonlySet<string>,
  configuredOutDir: string,
  logger: { warn(message: string): void },
): string {
  const dirs = [...writtenDirs];
  const chosen =
    writtenDirs.size === 0 || writtenDirs.has(configuredOutDir)
      ? configuredOutDir
      : dirs[dirs.length - 1];
  const leftOut = dirs.filter((dir) => dir !== chosen);
  if (leftOut.length > 0) {
    logger.warn(
      `[${PLUGIN_NAME}] the build wrote ${dirs.length} output directories. Only ${chosen} deploys, which leaves ${leftOut.join(", ")} out of the deployment`,
    );
  }
  return chosen;
}

/** Build-metadata files that may sit outside `.vite/` when configured as paths. */
function metadataFiles(build: {
  manifest?: boolean | string;
  ssrManifest?: boolean | string;
}): string[] {
  return [build.manifest, build.ssrManifest].filter(
    (value): value is string => typeof value === "string",
  );
}

function configWarnings(
  config: ResolvedConfig,
  server: DeclaredServer | null,
): string[] {
  const warnings: string[] = [];
  // A proxy rule for a prefix the declaration already routes does have a
  // backend on the deployment. Only the rest are dev-only.
  const declared = new Set(
    (server?.routes ?? [])
      .map((route) => route.replace(/\/+$/, ""))
      .filter(Boolean),
  );
  const proxy = {
    ...(config.server?.proxy ?? {}),
    ...(config.preview?.proxy ?? {}),
  };
  const prefixes = Object.keys(proxy).filter(
    (key) => !declared.has(key.replace(/\/+$/, "")),
  );
  if (prefixes.length > 0) {
    warnings.push(
      `proxy rules (${prefixes.join(", ")}) only exist in dev and preview, so those paths have no backend on the deployment. Declare the server in amplify.jsonc (servers.<name>) so it deploys too`,
    );
  }
  if (
    (config as { experimental?: { renderBuiltUrl?: unknown } }).experimental
      ?.renderBuiltUrl
  ) {
    warnings.push(
      `experimental.renderBuiltUrl rewrites built URLs per file, but the deployment serves files at their output paths under base, which may not match the rewritten URLs`,
    );
  }
  return warnings;
}
