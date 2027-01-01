import { escapeRegex } from "./canonical-path.js";

interface OutputOptionsLike {
  assetFileNames?: unknown;
  sanitizeFileName?: unknown;
}

interface BundleItemLike {
  type: "chunk" | "asset";
  fileName: string;
  /** Rolldown (Vite 8): authoritative per-file content-address flag. */
  immutable?: boolean;
  /** Rollup chunks: final name with the hash placeholder still unexpanded. */
  preliminaryFileName?: string;
  name?: string;
  names?: string[];
  originalFileName?: string | null;
  originalFileNames?: string[];
  source?: unknown;
}

interface PreRenderedAssetLike {
  names?: string[];
  source?: unknown;
}

/**
 * Asset identity (its source names) -> template string -> how many times the
 * template was applied to that identity. Identity must not involve the asset
 * bytes: Vite names CSS with an internal marker it strips again before
 * `writeBundle`, so content differs between the two sides.
 */
export type AssetTemplateRecord = Map<string, Map<string, number>>;

/**
 * One record per wrapped `assetFileNames`, so counts can never mix across
 * Rollup outputs (two `output` entries) or across builder environments
 * sharing one plugin instance: `writeBundle` receives the same wrapper
 * function inside its normalized options and reads exactly the applications
 * of its own output.
 */
const recordsByWrapper = new WeakMap<object, AssetTemplateRecord>();

const ROLLUP_HASH_PLACEHOLDER = /!~\{[\w$]+\}~/;
const HASH_TOKEN = /\[hash(?::\d+)?\]/;
// Rollup truncates every hash to at most MAX_HASH_SIZE characters.
const ROLLUP_MAX_HASH_SIZE = 21;

/**
 * Wraps `assetFileNames` so every template application is recorded against the
 * asset's identity. Rollup consults the template only for assets emitted
 * without an explicit `fileName`, so the record is the ground truth for which
 * names carry a `[hash]`. An explicit name that merely looks hashed
 * (`version-snapshot.txt`) never reaches it.
 */
export function wrapAssetFileNames<T extends { assetFileNames?: unknown }>(
  outputOptions: T,
): T {
  const original = outputOptions.assetFileNames;
  if (original === undefined) return outputOptions;
  const record: AssetTemplateRecord = new Map();
  const wrapped = (info: PreRenderedAssetLike): string => {
    const template =
      typeof original === "function"
        ? (original as (info: PreRenderedAssetLike) => string)(info)
        : (original as string);
    try {
      const identity = assetIdentity(info);
      if (typeof template === "string") {
        let templates = record.get(identity);
        if (!templates) record.set(identity, (templates = new Map()));
        templates.set(template, (templates.get(template) ?? 0) + 1);
      }
    } catch {
      // Recording must never break a build: a failure only leaves the asset
      // mutable.
    }
    return template;
  };
  recordsByWrapper.set(wrapped, record);
  return { ...outputOptions, assetFileNames: wrapped };
}

/**
 * Collects the bundle files whose names are provably content-hashed, so they
 * can be cached immutably. Signals, strongest first:
 *
 * - Rolldown marks every chunk and asset with `immutable` (covers string and
 *   function templates, and `emitFile`).
 * - Rollup chunks keep the unexpanded `[hash]` placeholder in
 *   `preliminaryFileName`.
 * - Rollup assets must have been seen by the wrapped `assetFileNames` of this
 *   output (so the template was applied here), the applied template must
 *   contain `[hash]`, and the emitted name must match that template's shape
 *   with `[name]` pinned to the asset's own (sanitized) source name. When
 *   more matching files share an identity than the template was applied to,
 *   one of them is a fixed-name alias of the hashed asset and they cannot be
 *   told apart, so none of them are immutable.
 *
 * `.html` files are never immutable regardless of signals. The output's record
 * is consumed: a watch rebuild observes its own applications afresh.
 */
export function collectImmutableFiles(
  options: OutputOptionsLike,
  bundle: Record<string, BundleItemLike>,
  into: Set<string>,
): void {
  const sanitize =
    typeof options.sanitizeFileName === "function"
      ? (options.sanitizeFileName as (name: string) => string)
      : undefined;
  const templateRecord =
    typeof options.assetFileNames === "function"
      ? recordsByWrapper.get(options.assetFileNames)
      : undefined;
  const assetsByIdentity = new Map<string, BundleItemLike[]>();
  for (const item of Object.values(bundle)) {
    // Pages are never immutable: their bytes change while their clean URLs
    // stay fixed.
    if (item.fileName.endsWith(".html")) continue;
    if (typeof item.immutable === "boolean") {
      if (item.immutable) into.add(item.fileName);
      continue;
    }
    if (item.type === "chunk") {
      if (ROLLUP_HASH_PLACEHOLDER.test(item.preliminaryFileName ?? "")) {
        into.add(item.fileName);
      }
      continue;
    }
    const identity = assetIdentity(item);
    const group = assetsByIdentity.get(identity);
    if (group) group.push(item);
    else assetsByIdentity.set(identity, [item]);
  }

  if (templateRecord) {
    for (const [identity, items] of assetsByIdentity) {
      const templates = templateRecord.get(identity);
      if (!templates) continue;
      for (const [template, applications] of templates) {
        const regex = templateToRegex(template, items[0].names?.[0], sanitize);
        if (!regex) continue;
        const matching = items.filter((item) => regex.test(item.fileName));
        if (matching.length === 0 || matching.length > applications) continue;
        for (const item of matching) into.add(item.fileName);
      }
    }
    templateRecord.clear();
  }
}

/** Stable identity of an asset across the template call and the bundle. */
function assetIdentity(asset: PreRenderedAssetLike): string {
  return (asset.names ?? []).join("\u0000");
}

/** File names the inner worker builds provably content-hashed and emitted. */
export type WorkerEvidence = Set<string>;

/** The URL references `referencedAssetNames` reads from one bundle. */
export interface BundleAssetReferences {
  /**
   * Vite's per-chunk record (`viteMetadata.importedAssets`). Null when no
   * chunk carries the metadata. On Vite 8 an entry can linger across watch
   * rebuilds after its reference was removed, so callers corroborate.
   */
  imported: Set<string> | null;
  /**
   * Rollup's own per-render record (`chunk.referencedFiles`): files a chunk
   * references through `ROLLUP_FILE_URL_<id>`. It is regenerated every
   * render, so it is always current, and a plugin-emitted file referenced
   * this way carries no source provenance at all.
   */
  rollup: Set<string>;
}

/**
 * One canonical spelling for a worker's source module, with the query and NUL
 * prefix stripped and POSIX separators, so an inner build's `facadeModuleId`
 * and the outer bundle's per-chunk rendered-module ids spell the same file
 * the same way.
 */
export function normalizeWorkerSource(id: string): string {
  return id
    .replace(/^\u0000+/, "")
    .split(/[?#]/)[0]
    .split("\\")
    .join("/");
}

/**
 * The worker source modules a bundle still consumes. A worker import module
 * (`?worker`/`?sharedworker`, inline included) renders into its consuming
 * chunk with its exports intact exactly while that code can still construct
 * the worker. A tree-shaken worker can keep an eager side effect in the chunk
 * but loses its exports. Works on the outer bundle and on an inner worker
 * build's own bundle alike (a worker spawning another worker).
 */
export function consumedWorkerSources(
  bundle: Record<string, BundleItemLike>,
): Set<string> {
  const consumed = new Set<string>();
  for (const item of Object.values(bundle)) {
    const chunk = item as BundleItemLike & {
      modules?: Record<
        string,
        { renderedExports?: string[]; renderedLength?: number } | undefined
      >;
    };
    if (chunk.type !== "chunk" || !chunk.modules) continue;
    for (const [id, rendered] of Object.entries(chunk.modules)) {
      const queryAt = id.indexOf("?");
      if (queryAt === -1) continue;
      const query = new URLSearchParams(id.slice(queryAt + 1));
      if (!query.has("worker") && !query.has("sharedworker")) continue;
      const used = rendered?.renderedExports
        ? rendered.renderedExports.length > 0
        : (rendered?.renderedLength ?? 0) > 0;
      if (used) consumed.add(normalizeWorkerSource(id));
    }
  }
  return consumed;
}

/**
 * Asset file names the bundle's chunks reference as URLs, read from Vite's
 * own per-chunk record (`viteMetadata.importedAssets`): every emitted file a
 * `?url` import, a `new URL(..., import.meta.url)` or a glob URL import
 * produced, keyed by the emitted name, so ownership is decided per output
 * file and never by shared source metadata. `imported` is null when no chunk
 * carries the metadata (a bundler without it), so callers can fall back.
 */
export function referencedAssetNames(
  bundle: Record<string, BundleItemLike>,
): BundleAssetReferences {
  let sawMetadata = false;
  const imported = new Set<string>();
  const rollup = new Set<string>();
  for (const item of Object.values(bundle)) {
    const chunk = item as BundleItemLike & {
      viteMetadata?: { importedAssets?: Iterable<string> };
      referencedFiles?: Iterable<string>;
    };
    if (chunk.type !== "chunk") continue;
    for (const name of chunk.referencedFiles ?? []) rollup.add(name);
    const assets = chunk.viteMetadata?.importedAssets;
    if (assets === undefined) continue;
    sawMetadata = true;
    for (const name of assets) imported.add(name);
  }
  return { imported: sawMetadata ? imported : null, rollup };
}

const wrappedWorkerPipelines = new WeakSet<object>();

/** One inner worker build's recorded URL references and its identities. */
export interface WorkerUrlRecord {
  /**
   * The inner build's entry modules, as absolute query-free file paths: the
   * identity a consuming output checks liveness against (an inline worker's
   * import module renders into the consumer with its exports intact exactly
   * while the app can still construct it).
   */
  sources: ReadonlySet<string>;
  /**
   * The inner build's emitted chunk fileNames: the outer-bundle witnesses an
   * external worker leaves (its emitted URL in some output's text, Rollup's
   * per-render references, or presence under a metadata-less bundler).
   */
  owners: ReadonlySet<string>;
  /**
   * The subset of `owners` that are entry chunks. Only an entry can show the
   * worker is in use: a lazy helper chunk two workers share is named by
   * whichever worker is live, so a witness on a non-entry owner would let one
   * live worker activate every record that happens to contain the shared
   * chunk. Liveness flows from the entry toward its imports, never
   * backwards.
   */
  entryOwners: ReadonlySet<string>;
  /**
   * Each owner chunk's emitted code. An owner name counts for this record
   * only while the file at that name still contains this build's code: two
   * workers sharing one fixed entry name never vouch for each other, while a
   * later hook that appends a banner or license footer (inside the inner
   * build or on the re-emitted outer asset) keeps the association.
   */
  ownerCode: ReadonlyMap<string, string>;
  assets: ReadonlySet<string>;
  /**
   * Worker source modules this inner build itself consumes (a nested
   * `?worker`/`?sharedworker` import rendered with exports): a live parent
   * makes these children live.
   */
  consumes: ReadonlySet<string>;
  /**
   * The inner chunks' code with each chunk's directory: a `new URL` child
   * worker leaves no import module anywhere, so a live parent's own text is
   * the witness that carries the child's emitted URL.
   */
  texts: ReadonlyArray<{ dir: string; text: string }>;
}

/**
 * Asset names the inner worker builds referenced as URLs, keyed by the
 * worker's source identity and replaced whenever that worker rebuilds. A
 * rebuilt worker that dropped a reference retires it, a worker that leaves
 * the build takes its references with it, and a cached, still-used worker
 * keeps them. Keying by source keeps two workers that share one emitted
 * entry name (`jobs/[name].js` twins) from overwriting each other's
 * references.
 */
export type WorkerUrlAssets = Map<string, WorkerUrlRecord>;

/**
 * Appends a recording plugin to the resolved worker plugin pipeline. Vite
 * bundles each worker in an inner build and re-emits the result into the
 * main bundle as a plain asset with every hashing signal stripped: Rolldown
 * flags the re-emitted asset `immutable: false`, and on Rollup it never
 * meets the main output's `assetFileNames`. The evidence is therefore
 * recorded inside the inner build, from the engine itself (Rolldown's
 * per-chunk immutable flag, Rollup's unexpanded hash placeholder). Only a
 * name the inner build emitted can match later, so an inlined worker (whose
 * files never reach the outer bundle) and a fixed or lookalike file name can
 * never borrow the policy. Vite 6, 7 and 8 all resolve `worker.plugins` to a
 * function returning the worker build's resolved config, whose plugin arrays
 * the inner build runs.
 */
export function recordWorkerEvidence(
  config: { worker?: { plugins?: unknown } },
  evidence: WorkerEvidence,
  referencedUrlAssets?: WorkerUrlAssets,
): void {
  const worker = config.worker;
  if (!worker || typeof worker.plugins !== "function") return;
  if (wrappedWorkerPipelines.has(worker.plugins)) return;
  const original = worker.plugins as (...args: unknown[]) => Promise<unknown>;
  const recorder = {
    name: "amplify:worker-evidence",
    // The inner build gets the same evidence machinery as the main output.
    // Rolldown's flags are authoritative. On Rollup, hashed chunks are
    // recognized by the unexpanded hash placeholder and assets by the wrapped
    // naming template, so a worker-imported data file is covered too.
    outputOptions(
      this: { meta?: { rolldownVersion?: string } },
      options: { assetFileNames?: unknown },
    ) {
      if (this.meta?.rolldownVersion) return null;
      return wrapAssetFileNames(options);
    },
    generateBundle: {
      // After every other inner plugin: a post-order hook that rewrites chunk
      // bytes (a Terser pass) runs first, so the recorded owner code is what
      // the outer bundle re-emits.
      order: "post" as const,
      handler(
        options: { assetFileNames?: unknown; sanitizeFileName?: unknown },
        bundle: Record<string, BundleItemLike>,
      ) {
        collectImmutableFiles(options, bundle, evidence);
        // URL references live inside the inner build too: the outer bundle
        // re-emits a worker's assets with the chunk metadata stripped, so a
        // document a worker hands out by URL is recorded here. Names survive
        // re-emission unchanged, like the hash evidence above. The record is
        // keyed by the worker's source entry, so two workers sharing one
        // emitted entry name keep separate records, and a re-run of the same
        // worker replaces its reference set. An empty set is recorded too, so
        // a rebuilt worker that dropped its reference retires it.
        if (referencedUrlAssets) {
          const { imported, rollup } = referencedAssetNames(bundle);
          const assets = new Set([...(imported ?? []), ...rollup]);
          const sources = new Set<string>();
          const owners = new Set<string>();
          const entryOwners = new Set<string>();
          const ownerCode = new Map<string, string>();
          const texts: { dir: string; text: string }[] = [];
          for (const item of Object.values(bundle)) {
            if (item.type !== "chunk") continue;
            owners.add(item.fileName);
            const chunk = item as BundleItemLike & {
              isEntry?: boolean;
              facadeModuleId?: string | null;
              code?: string;
            };
            if (chunk.isEntry) entryOwners.add(item.fileName);
            if (typeof chunk.code === "string") {
              ownerCode.set(item.fileName, chunk.code);
              const dir = item.fileName.includes("/")
                ? item.fileName.slice(0, item.fileName.lastIndexOf("/"))
                : "";
              texts.push({ dir, text: chunk.code });
            }
            if (chunk.isEntry && typeof chunk.facadeModuleId === "string") {
              sources.add(normalizeWorkerSource(chunk.facadeModuleId));
            }
          }
          const key =
            sources.size > 0
              ? [...sources].sort().join("\u0000")
              : [...owners].sort().join("\u0000");
          referencedUrlAssets.set(key, {
            sources,
            owners,
            entryOwners: entryOwners.size > 0 ? entryOwners : owners,
            ownerCode,
            assets,
            consumes: consumedWorkerSources(bundle),
            texts,
          });
        }
      },
    },
  };
  const wrapped = async (...args: unknown[]): Promise<unknown> => {
    const resolved = (await original(...args)) as {
      plugins?: unknown[];
      environments?: Record<string, { plugins?: unknown[] }>;
    } | null;
    // Both spellings, whichever the engine's BuildEnvironment reads.
    if (Array.isArray(resolved?.plugins)) {
      resolved.plugins = [...resolved.plugins, recorder];
    }
    const client = resolved?.environments?.client;
    if (client && Array.isArray(client.plugins)) {
      client.plugins = [...client.plugins, recorder];
    }
    return resolved;
  };
  wrappedWorkerPipelines.add(wrapped);
  worker.plugins = wrapped;
}

/**
 * Marks re-emitted worker files by exact name against the inner builds'
 * recorded evidence. The evidence persists for the plugin instance: a watch
 * rebuild reuses Vite's cached worker bundle without rerunning the inner
 * build, so a name recorded on the first pass keeps its evidence on later
 * passes. A name missing from the current bundle never matches.
 */
export function collectWorkerHashedFiles(
  bundle: Record<string, BundleItemLike>,
  evidence: WorkerEvidence,
  into: Set<string>,
): void {
  if (evidence.size === 0) return;
  for (const item of Object.values(bundle)) {
    if (item.type === "asset" && evidence.has(item.fileName)) {
      into.add(item.fileName);
    }
  }
}

// Rollup expands `[hash]` to DEFAULT_HASH_SIZE (8) characters, as it does
// `[hash:0]` (a zero size falls back to the default), and `[hash:n]` to
// exactly min(n, 21). Anything looser lets short readable tags
// (`version-latest.txt`) pass as hashes.
function hashPattern(token: string): string {
  const requested = token === "hash" ? 8 : Number(token.slice("hash:".length));
  const length = requested >= 1 ? Math.min(requested, ROLLUP_MAX_HASH_SIZE) : 8;
  return `[A-Za-z0-9_-]{${length}}`;
}

/**
 * Translates a Rollup/Rolldown file-name template into a whole-name regex, or
 * returns undefined when the template cannot guarantee hashing. When the
 * asset's source name is known, `[name]` matches that name literally instead
 * of any text, since Rollup substitutes exactly that name, so a differently
 * named file can never borrow the template's shape.
 */
export function templateToRegex(
  template: string | undefined,
  sourceName?: string,
  sanitize?: (name: string) => string,
): RegExp | undefined {
  if (typeof template !== "string" || !HASH_TOKEN.test(template)) {
    return undefined;
  }
  const namePattern = nameLiteral(sourceName, sanitize);
  let out = "^";
  let rest = template;
  while (rest.length > 0) {
    const open = rest.indexOf("[");
    if (open === -1) {
      out += escapeRegex(rest);
      break;
    }
    const close = rest.indexOf("]", open);
    if (close === -1) {
      out += escapeRegex(rest);
      break;
    }
    out += escapeRegex(rest.slice(0, open));
    const token = rest.slice(open + 1, close);
    if (token === "hash" || /^hash:\d+$/.test(token)) {
      out += hashPattern(token);
    } else if (token === "extname") {
      out += "(?:\\.[^/.]+)?";
    } else if (token === "ext") {
      out += "[^/.]*";
    } else if (token === "name") {
      out += namePattern ?? ".+?";
    } else {
      out += "[^/]+?";
    }
    rest = rest.slice(close + 1);
  }
  out += "$";
  return new RegExp(out);
}

/**
 * The literal Rollup substitutes for `[name]`. Rollup sanitizes the whole
 * source name first, then strips the sanitized name's extension. This
 * function follows the same order, so an extension-sensitive
 * `sanitizeFileName` sees the same input here as in Rollup.
 */
function nameLiteral(
  sourceName: string | undefined,
  sanitize: ((name: string) => string) | undefined,
): string | undefined {
  if (!sourceName) return undefined;
  let base = sourceName;
  if (sanitize) {
    try {
      base = sanitize(base);
    } catch {
      // Keep the unsanitized name: a mismatch only costs immutability.
    }
  }
  const slash = base.lastIndexOf("/");
  const dot = base.lastIndexOf(".");
  if (dot > slash + 1) base = base.slice(0, dot);
  return escapeRegex(base);
}
