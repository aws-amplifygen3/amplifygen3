import * as fs from "fs";
import * as path from "path";
import type { ResolvedConfig } from "vite";
import { publicAssetPath, type ServerEmittedAssets } from "./emit.js";

const SERVER_ASSETS_STATE = "server-assets.json";

/** Where the state persists, for callers that snapshot or restore it whole. */
export function serverAssetsStatePath(root: string): string {
  return path.join(root, ".amplify", SERVER_ASSETS_STATE);
}

/**
 * One server build's bookkeeping, keyed by what it built: environment name,
 * config file and the build's entry modules. The inputs are the identity.
 * Two independent `vite build --ssr` commands with distinct entries coexist
 * whatever their mode or output directory, while the same entry rebuilt
 * under another mode or into another directory is an earlier release of the
 * same thing and is replaced. Mode and output directories make poor keys:
 * both can change between releases of one input, so a key on either one
 * would drop a live producer's assets or ship a stale one's.
 */
export interface ProducerRecord {
  environment: string;
  /** Project-root-relative POSIX path of the config file ("" when inline). */
  config: string;
  /** The mode the record was built under: pruning context, not identity. */
  mode: string;
  /**
   * The state revision of this producer's last successful refresh. A producer
   * that has refreshed since a shared file's bytes were agreed is emitting a
   * current choice, not a stale leftover. This signal makes shared-asset
   * decisions independent of build order.
   */
  lastRefresh: number;
  /**
   * Sorted entry-module ids of the build (project-root-relative POSIX for
   * files, raw ids for virtual modules). Empty for a server build whose
   * bundle kept no entry chunk, such as a stylesheet-only input. The next
   * build of its environment and config supersedes such a record.
   */
  entries: string[];
  /** The producer's outputs' emitted assets, latest build. */
  outputs: ServerEmittedAssets[];
  /** Static files this producer owns in `.amplify/static`. */
  deployed: string[];
  /**
   * The extra runtime resolution conditions this producer's environment
   * declared, replaced on every rebuild of the producer. Packaging unions the
   * conditions of every contributing producer: two named server environments
   * feeding one compute each keep their own declaration, whichever built last.
   */
  conditions: string[];
  /**
   * The directory this producer's build was invoked from, project-root-
   * relative POSIX ("" for the root). The packaged compute starts in the
   * directory of the build that produced its entry, so an ancillary server
   * environment built from elsewhere never changes where the page renderer
   * reads its files.
   */
  workingDirectory: string;
  /**
   * The entry chunk files this producer's build emitted, project-root-
   * relative POSIX: how a packaged server entry finds the producer whose
   * build created it.
   */
  builtEntries: string[];
}

/**
 * Server-asset bookkeeping persisted in `.amplify/` across processes, beside
 * the deployment it describes: it survives a dependency-cache reset
 * (`npm ci`, a cleared or split `cacheDir`), is never shared between two
 * apps, and resets exactly when the deployment directory does.
 */
export interface ServerAssetsState {
  producers: Record<string, ProducerRecord>;
  /**
   * Absolute project root this state was written from. Entry identities are
   * stored root-relative (`../` reaches workspace siblings), so moving the
   * whole checkout keeps every producer's identity. Reading a state file
   * written from another root re-anchors a `../` entry whose file stayed at
   * the recorded location, such as a linked package.
   */
  root?: string;
  /** Monotonic counter, +1 per successful reconcile (client emit or refresh). */
  revision?: number;
  /**
   * Each shared file's last agreed bytes: the sha256 every claiming producer
   * emitted the last time they all matched, and the revision at which that
   * hash was first established. A claimant that has not refreshed since the
   * establishment is stale (its recorded output is older than that revision).
   * One that has refreshed since is making a current choice. A release is
   * consistent when at most one current byte sequence exists per shared URL,
   * judged identically whichever producer ran last.
   */
  agreed?: Record<string, { hash: string; at: number }>;
  /**
   * Every file the client build emitted, public (static-root-relative)
   * POSIX: the inventory behind client precedence. A refresh consults it so
   * no server build can write, hold, own or retire a URL the client's build
   * produced, whatever the per-producer ownership bookkeeping says.
   */
  clientFiles?: string[];
  /** The client build's normalized base (the static plan's own base). */
  staticBase?: string;
  /**
   * The client build's resolved appType: its routing contract. A server-only
   * refresh regenerates clean URLs under this value, not under whatever the
   * renderer's own config invocation resolves to.
   */
  staticAppType?: "spa" | "mpa" | "custom";
  /**
   * The client pass's own resolved runtime conditions, replaced (or cleared)
   * on every client build. The client owns this slot, so conditions a past
   * release declared and the current one retired never displace the branch
   * the runtime selects.
   */
  clientConditions?: string[];
  /**
   * The directory the server build was invoked from, project-root-relative
   * POSIX ("" for the root itself). The packaged compute starts there, and
   * the value belongs to the server's own build: a client-only pass
   * repackaging unchanged compute reuses it instead of imposing its own
   * invocation directory. Absent in states no server build wrote.
   */
  workingDirectory?: string;
  /**
   * The generated `amplify({ ssr })` server: the wrapper's
   * project-root-relative entrypoint, remembered so a later client build can
   * package it without rerunning the server build, and the built SSR entry
   * (wrapper-directory-relative) the wrapper fronts. Any later build needs
   * that entry to regenerate the wrapper from the current declaration.
   */
  ssrServer?: { entrypoint: string; entry: string };
}

/** The identity a build records and retires producers under. */
export interface BuildIdentity {
  /** Project-root-relative POSIX path of the config file ("" when inline). */
  config: string;
  mode: string;
}

export function buildIdentity(
  config: ResolvedConfig,
  root: string,
): BuildIdentity {
  return {
    config: config.configFile
      ? path.relative(root, config.configFile).split(path.sep).join("/")
      : "",
    mode: config.mode ?? "",
  };
}

export function producerKey(
  environment: string,
  config: string,
  entries: string[],
): string {
  return [environment, config, ...entries].join("\u0000");
}

/**
 * A server build is a release of its entry modules. Any other producer of the
 * same environment and config file that built one of the same entries (under
 * another mode, into another output directory, or grouped with different
 * siblings) is an earlier release of that input, not a parallel half.
 * Parallel halves have disjoint entries and are untouched. The earlier
 * releases are dropped so a complete build cannot ship their bytes, and their
 * deployed files are returned so this build's packaging retires them. A
 * record without entries (a server build whose bundle kept no entry chunk,
 * such as a stylesheet-only input) cannot be told apart from an earlier
 * release, so it is superseded too.
 */
export function supersedeEarlierReleases(
  state: ServerAssetsState,
  environment: string,
  config: string,
  entries: string[],
  logger: { info(message: string): void },
): string[] {
  const key = producerKey(environment, config, entries);
  const retired: string[] = [];
  for (const [other, producer] of Object.entries(state.producers)) {
    if (
      other === key ||
      producer.environment !== environment ||
      producer.config !== config
    ) {
      continue;
    }
    const earlier =
      producer.entries.length === 0 ||
      producer.entries.some((entry) => entries.includes(entry));
    if (!earlier) continue;
    retired.push(...producer.deployed);
    delete state.producers[other];
    logger.info(
      `[amplify] this build of environment "${environment}" supersedes its earlier build${producer.entries.length > 0 ? ` of ${producer.entries.join(", ")}` : ""}, and the superseded assets leave the deployment. Parallel variants of one entry belong in separate config files`,
    );
  }
  return retired;
}

/** The parsed state file before validation: every field is untrusted. */
type StoredState = { [K in keyof ServerAssetsState]?: unknown };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function parseOutput(value: unknown): ServerEmittedAssets | null {
  if (!isObject(value)) return null;
  const { dir, files, immutable, base } = value;
  return typeof dir === "string" &&
    isStringArray(files) &&
    isStringArray(immutable) &&
    typeof base === "string"
    ? { dir, files, immutable, base }
    : null;
}

function parseProducer(value: unknown): ProducerRecord | null {
  if (!isObject(value) || !Array.isArray(value.outputs)) return null;
  const outputs: ServerEmittedAssets[] = [];
  for (const item of value.outputs) {
    const output = parseOutput(item);
    if (output === null) return null;
    outputs.push(output);
  }
  const {
    environment,
    config,
    mode,
    lastRefresh,
    entries,
    deployed,
    conditions,
    workingDirectory,
    builtEntries,
  } = value;
  if (
    typeof environment !== "string" ||
    typeof config !== "string" ||
    typeof mode !== "string" ||
    typeof lastRefresh !== "number" ||
    !isStringArray(entries) ||
    !isStringArray(deployed) ||
    !isStringArray(conditions) ||
    typeof workingDirectory !== "string" ||
    !isStringArray(builtEntries)
  ) {
    return null;
  }
  return {
    environment,
    config,
    mode,
    lastRefresh,
    entries,
    outputs,
    deployed,
    conditions,
    workingDirectory,
    builtEntries,
  };
}

function parseAgreement(value: unknown): { hash: string; at: number } | null {
  if (!isObject(value)) return null;
  const { hash, at } = value;
  return typeof hash === "string" && typeof at === "number"
    ? { hash, at }
    : null;
}

function parseSsrServer(
  value: unknown,
): { entrypoint: string; entry: string } | null {
  if (!isObject(value)) return null;
  const { entrypoint, entry } = value;
  return typeof entrypoint === "string" && typeof entry === "string"
    ? { entrypoint, entry }
    : null;
}

/**
 * The separate-command build orders (`vite build --ssr` before `vite build`)
 * cross process boundaries. The server builds' emitted assets and the files
 * they own in the deployment are remembered in `.amplify/`, so the client
 * build can merge them and the next refresh can replace or retire them.
 * Reading never throws on a corrupt or hand-edited file. A file that is not
 * a JSON object reads as null. A producer record or agreement that does not
 * match what `writeServerAssetsState` writes is skipped, and so is any other
 * value of the wrong type.
 */
export function readServerAssetsState(root: string): ServerAssetsState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      fs.readFileSync(path.join(root, ".amplify", SERVER_ASSETS_STATE), "utf8"),
    );
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const stored: StoredState = parsed;
  const producers: Record<string, ProducerRecord> = {};
  for (const [key, value] of Object.entries(
    isObject(stored.producers) ? stored.producers : {},
  )) {
    const record = parseProducer(value);
    if (record) producers[key] = record;
  }
  // A relative real entry is re-anchored when its file is not where the
  // current root says but still sits where the recorded root said (a linked
  // package that stayed in place while the checkout moved). The entry keeps
  // naming that original location, so the producer is neither read as
  // deleted nor split from the next build's identity.
  const recordedRoot =
    typeof stored.root === "string" && stored.root.length > 0
      ? stored.root
      : root;
  const reanchorEntry = (entry: string): string => {
    const file = entry.split(/[?#]/)[0];
    const suffix = entry.slice(file.length);
    // Only an entry recorded outside the project (`../`) can name a file
    // that did not travel with the checkout: a linked package at a fixed
    // location. An in-project spelling always means the checkout's own
    // copy. When that file is gone here, it was deleted here, and finding a
    // same-named file at the recorded old location (a prior checkout this
    // one was copied from) must not resurrect the producer. An absolute
    // entry (the writer keeps only a cross-drive path absolute) stays as
    // recorded.
    if (
      entry.startsWith("\u0000") ||
      !file.startsWith("../") ||
      path.resolve(recordedRoot) === path.resolve(root) ||
      fs.existsSync(path.resolve(root, file))
    ) {
      return entry;
    }
    const original = path.resolve(recordedRoot, file);
    if (!fs.existsSync(original)) return entry;
    // The owning package decides which semantics apply. If its package.json
    // traveled to the same relative location with the same name, a missing
    // entry file was deleted or renamed here. Otherwise the still-existing
    // original location is a fixed outside dependency.
    if (entryPackageTraveled(root, recordedRoot, original, file)) {
      return entry;
    }
    const relative = path.relative(root, original);
    return (
      (path.isAbsolute(relative) ? original : relative) // cross-drive
        .split(path.sep)
        .join("/") + suffix
    );
  };
  for (const producer of Object.values(producers)) {
    producer.entries = producer.entries.map(reanchorEntry);
  }
  const agreed: Record<string, { hash: string; at: number }> = {};
  for (const [file, value] of Object.entries(
    isObject(stored.agreed) ? stored.agreed : {},
  )) {
    const agreement = parseAgreement(value);
    if (agreement) agreed[file] = agreement;
  }
  const clientFiles = Array.isArray(stored.clientFiles)
    ? stored.clientFiles.filter(
        (file): file is string => typeof file === "string",
      )
    : null;
  const staticBase =
    typeof stored.staticBase === "string" ? stored.staticBase : null;
  const staticAppType =
    stored.staticAppType === "spa" ||
    stored.staticAppType === "mpa" ||
    stored.staticAppType === "custom"
      ? stored.staticAppType
      : null;
  const clientConditions = Array.isArray(stored.clientConditions)
    ? stored.clientConditions.filter(
        (value): value is string => typeof value === "string",
      )
    : null;
  const ssrServer = parseSsrServer(stored.ssrServer);
  return {
    producers,
    root,
    revision: typeof stored.revision === "number" ? stored.revision : 0,
    ...(Object.keys(agreed).length > 0 ? { agreed } : {}),
    ...(clientFiles ? { clientFiles } : {}),
    ...(staticBase ? { staticBase } : {}),
    ...(staticAppType ? { staticAppType } : {}),
    ...(clientConditions && clientConditions.length > 0
      ? { clientConditions }
      : {}),
    ...(typeof stored.workingDirectory === "string"
      ? { workingDirectory: stored.workingDirectory }
      : {}),
    ...(ssrServer ? { ssrServer } : {}),
  };
}

/**
 * The owning package of `file`: the nearest ancestor directory whose
 * package.json declares a name. A nameless manifest (`{"type":"module"}`, a
 * nested module-format marker) only sets module format and is no identity
 * boundary, so the walk continues above it. The walk is bounded and never
 * throws.
 */
function owningPackage(
  file: string,
): { relativeToOwner: (base: string) => string; name: string } | null {
  let dir = path.dirname(file);
  for (let i = 0; i < 20; i++) {
    const manifest = path.join(dir, "package.json");
    if (fs.existsSync(manifest)) {
      const name = readPackageName(manifest);
      if (name !== null) {
        const owner = dir;
        return {
          relativeToOwner: (base: string) => path.relative(base, owner),
          name,
        };
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function readPackageName(manifest: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifest, "utf8")) as {
      name?: unknown;
    };
    return typeof parsed.name === "string" ? parsed.name : null;
  } catch {
    return null;
  }
}

/**
 * Whether the package that owned `originalAbsolute` (an entry recorded from
 * `recordedRoot`, outside the project) traveled to this checkout: its
 * package.json exists at the same relative location from the current root
 * and declares the same name. Then a missing entry file means deleted or
 * renamed here (reorganizing `src/` included) and must not resurrect from
 * the old checkout. A different or absent manifest at that location (an
 * unrelated same-named directory, or nothing) means the recorded package did
 * not travel, so the still-existing original location keeps the identity: a
 * linked dependency at a fixed path. Without any named manifest to compare,
 * the presence of the entry's own directory decides.
 */
function entryPackageTraveled(
  root: string,
  recordedRoot: string,
  originalAbsolute: string,
  spelledFile: string,
): boolean {
  const pkg = owningPackage(originalAbsolute);
  if (pkg === null) {
    return fs.existsSync(path.dirname(path.resolve(root, spelledFile)));
  }
  const currentOwner = path.resolve(root, pkg.relativeToOwner(recordedRoot));
  const manifest = path.join(currentOwner, "package.json");
  if (!fs.existsSync(manifest)) return false;
  return readPackageName(manifest) === pkg.name;
}

export function writeServerAssetsState(
  root: string,
  state: ServerAssetsState,
): void {
  try {
    const amplifyDir = path.join(root, ".amplify");
    fs.mkdirSync(amplifyDir, { recursive: true });
    fs.writeFileSync(
      path.join(amplifyDir, SERVER_ASSETS_STATE),
      JSON.stringify({ ...state, root }, null, 2) + "\n",
    );
  } catch {
    // Remembering across processes is best-effort. The same-process path and
    // a rerun of the server build still merge the assets.
  }
}

/**
 * The runtime conditions the packaging must trace under: the calling build's
 * own resolution, the client-declared record, and every live producer's
 * remembered declaration, united. Two named server environments feeding one
 * compute each contribute their own conditions whatever the build order, and
 * a client pass with its own declaration never masks a renderer's.
 */
export function unionedRuntimeConditions(
  state: ServerAssetsState | null,
  own: readonly string[],
): string[] {
  const union = new Set<string>(own);
  for (const condition of state?.clientConditions ?? []) union.add(condition);
  for (const producer of Object.values(state?.producers ?? {})) {
    for (const condition of producer.conditions) union.add(condition);
  }
  return [...union];
}

/** Every producer's recorded outputs, flattened for the client emit. */
export function allServerOutputs(
  state: ServerAssetsState | null,
): ServerEmittedAssets[] | null {
  if (!state) return null;
  const all = Object.values(state.producers).flatMap(
    (producer) => producer.outputs,
  );
  return all;
}

/**
 * Drops producers whose builds can never run again, so their assets stop
 * shipping from a stale output directory, and returns the deployed files the
 * caller must retire with its own:
 *
 * - A producer whose recording config file is gone: nothing can rebuild or
 *   retire it (deleting the config is how a split-config setup retires one).
 * - A producer whose entry file is gone: a deleted or renamed source entry
 *   can never rebuild as recorded, so its assets would otherwise outlive the
 *   refactor that removed them. Virtual entries and records without entries
 *   are exempt (the latter are superseded by the next build instead).
 * - A custom environment the current build's config does not declare, judged
 *   only by the build that recorded it (same config file and mode). Another
 *   config file, or another mode of the same file, never saw the environment
 *   and must not treat it as removed. The default "ssr"/"client" names stay
 *   exempt, because a client-only command resolves without the classic "ssr"
 *   environment even while `vite build --ssr` legitimately records under it.
 */
export function pruneRemovedProducers(
  state: ServerAssetsState,
  config: ResolvedConfig,
  root: string,
  logger: { info(message: string): void },
): string[] {
  const environments = new Set(
    Object.keys(
      (config as { environments?: Record<string, unknown> }).environments ?? {},
    ),
  );
  const current = buildIdentity(config, root);
  const retired: string[] = [];
  for (const [key, producer] of Object.entries(state.producers)) {
    const configGone =
      producer.config !== "" &&
      !fs.existsSync(path.resolve(root, producer.config));
    const entryGone = producer.entries.some((entry) => {
      // Always-virtual entries have no file to check. The writer stores their
      // identity relative to the project root, so a live sibling or a moved
      // checkout never reads as deleted.
      if (entry.startsWith("\u0000")) return false;
      // An entry id may carry a query or fragment. The file is what exists.
      // Root-relative `../` spellings reach real workspace siblings.
      return !fs.existsSync(path.resolve(root, entry.split(/[?#]/)[0]));
    });
    const sameBuild =
      producer.config === current.config && producer.mode === current.mode;
    const removedHere =
      sameBuild &&
      !environments.has(producer.environment) &&
      producer.environment !== "ssr" &&
      producer.environment !== "client";
    if (!configGone && !entryGone && !removedHere) continue;
    retired.push(...producer.deployed);
    delete state.producers[key];
    logger.info(
      entryGone && !configGone
        ? `[amplify] the entry of environment "${producer.environment}" (${producer.entries.join(", ")}) is gone, so its server-emitted assets leave the deployment`
        : `[amplify] environment "${producer.environment}" is gone from the Vite config, so its server-emitted assets leave the deployment`,
    );
  }
  return retired;
}

/** Files every other producer owns: never retired by `except`'s refresh. */
export function protectedFilesExcept(
  state: ServerAssetsState,
  except: string,
): Set<string> {
  const files = new Set<string>();
  for (const [key, producer] of Object.entries(state.producers)) {
    if (key === except) continue;
    for (const file of producer.deployed) files.add(file);
  }
  return files;
}

/**
 * Attributes the files a client emit copied back to the producer whose
 * record listed them, so the next refresh of each producer can replace or
 * retire exactly its own files.
 */
export function splitDeployedByProducer(
  state: ServerAssetsState,
  deployed: string[],
): void {
  const deployedSet = new Set(deployed);
  for (const producer of Object.values(state.producers)) {
    producer.deployed = producer.outputs
      .flatMap((record) =>
        record.files.map((file) => publicAssetPath(record, file)),
      )
      .filter((key) => deployedSet.has(key));
  }
}
