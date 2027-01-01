import { existsSync, statSync, promises as fsPromises } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { nodeFileTrace, resolve as nftResolve } from "@vercel/nft";

// nft's placeholder for a path segment it could not evaluate statically.
const NFT_WILDCARD = "\x1a";

/**
 * The raw result of one trace: the project files a compute needs at runtime, as
 * POSIX paths relative to the project root, plus anything nft could not resolve.
 *
 * Only leaves are listed; a directory is never a member. `selectionFromFiles`
 * derives the directory view the walks need from these paths, so an intentionally
 * empty directory is not represented here and is not packaged under tracing.
 */
export interface TraceResult {
  /** POSIX, project-root-relative paths of every file to package. */
  readonly files: ReadonlySet<string>;
  /** Human-readable notes (unresolved dynamic requires, etc.) worth surfacing. */
  readonly warnings: readonly string[];
}

/**
 * The trace could not read a source file it reached, so its imports were never
 * seen and the file set is incomplete by construction. Unlike an unresolved
 * dynamic `require`, there is no configuration in which this is fine, so the
 * caller fails the build instead of warning.
 */
export class TraceParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceParseError";
  }
}

/**
 * Only the module attempt is terminal: nft tries script first and module
 * second, so a lone "as script" failure (top-level await, say) means the
 * module parse succeeded and the file was analyzed.
 */
const PARSE_FAILURE = /^Failed to parse (.+?) as module/;
const SCRIPT_PARSE_NOTE = /^Failed to parse .+? as script/;
const TYPESCRIPT_FILE = /\.[cm]?tsx?$/i;
/**
 * Files whose imports the trace needs. nft "parses" every file it pulls into
 * the closure, including a `LICENSE` text file read with `fs.readFileSync`, a
 * native `.node` addon or a `.json` file, and reports a parse failure for each.
 * Those carry no imports, so nothing is lost; only an unparsed source file
 * means dependencies were never discovered.
 */
const SOURCE_FILE = /\.([cm]?jsx?|[cm]?tsx?)$/i;

/**
 * Builds the error for the files nft could not parse. nft reports a file once
 * per module system it tried (script, then module), so paths are deduplicated.
 */
function parseFailureError(
  projectRoot: string,
  parseFailures: readonly string[],
): TraceParseError {
  const files = [...new Set(parseFailures)].map((f) =>
    toPosixRelative(projectRoot, f),
  );
  const typescript = files.filter((f) => TYPESCRIPT_FILE.test(f));
  const cause =
    typescript.length === files.length
      ? "The dependency trace reads JavaScript only; a TypeScript file stops it at the first type annotation, so the modules it imports are missing from the artifact. Compile the server first and point the entrypoint at the compiled output."
      : "The dependency trace could not parse the file, so the modules it imports are missing from the artifact. Fix the syntax error, or disable tracing to package the whole project.";
  return new TraceParseError(
    `Dependency trace could not read ${files.length === 1 ? "a file" : `${files.length} files`} the server loads: ${files.join(", ")}. ${cause}`,
  );
}

/**
 * What the trace selected, in the two shapes the walks need.
 *
 * `files` answers "package this entry?" for a leaf. `directories` answers "can
 * anything selected live under this directory?" — it holds every ancestor of
 * every selected path, so a walk can decline to `readdir` a subtree that cannot
 * contribute. Both are required for the trace to isolate the build rather than
 * only the artifact: without the directory view the walks still traverse (and
 * can fail on) unrelated subtrees such as an unreadable cache or secret mount.
 *
 * A single object rather than two loose sets, because a caller that received one
 * without the other would silently reintroduce that gap.
 */
export interface TraceSelection {
  /** Selected leaf paths: files, and symlink entries the trace resolved through. */
  readonly files: ReadonlySet<string>;
  /**
   * Every directory on the path to a selected entry, project-relative POSIX,
   * without a trailing slash. `""` (the project root) is never included: the
   * root is always traversed.
   */
  readonly directories: ReadonlySet<string>;
}

/**
 * Derives the directory view from selected leaf paths.
 *
 * Every ancestor segment of every selected path becomes a member, so
 * `nested/deep/util.js` admits both `nested` and `nested/deep`. Precomputed once
 * rather than tested by scanning `files` per directory, which would be O(files)
 * at every directory of a large tree.
 */
export function selectionFromFiles(files: ReadonlySet<string>): TraceSelection {
  const directories = new Set<string>();

  for (const file of files) {
    let slash = file.lastIndexOf("/");
    while (slash > 0) {
      const parent = file.slice(0, slash);
      if (directories.has(parent)) {
        // Every shorter ancestor was added with it on an earlier pass.
        break;
      }
      directories.add(parent);
      slash = parent.lastIndexOf("/");
    }
  }

  return { files, directories };
}

function packageName(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@")
    ? segments.slice(0, 2).join("/")
    : segments[0];
}

/**
 * True when `specifier` names a package that is not installed on any
 * `node_modules` path `parent` resolves from, such as `debug`'s optional
 * `supports-color`. The runtime cannot load it either, so tracing has nothing
 * to package and nothing to warn about.
 */
export function isUninstalledPackage(
  specifier: string,
  parent: string,
): boolean {
  if (
    specifier.includes(NFT_WILDCARD) ||
    /^[.#/]/.test(specifier) ||
    path.isAbsolute(specifier)
  ) {
    return false;
  }
  const name = packageName(specifier);
  const lookup = createRequire(parent).resolve.paths(name);
  if (lookup === null) {
    return false;
  }
  return !lookup.some((directory) => existsSync(path.join(directory, name)));
}

function toPosixRelative(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join(path.posix.sep);
}

/**
 * Rollup's `import.meta.url` shim for CommonJS output: a ternary choosing
 * between `pathToFileURL(__filename)` (Node) and a document-based URL
 * (browser). The ternary defeats nft's static evaluation, so an asset read
 * through it (an SSR HTML template, say) is silently left out of the
 * artifact. The compute only runs the Node branch.
 */
const CJS_IMPORT_META_URL_SHIM =
  /[A-Za-z_$][\w$]*\s*\?\s*(require\(["'](?:node:)?url["']\)\s*\.pathToFileURL\(__filename\)\.href)\s*:\s*[A-Za-z_$][\w$]*\s*&&\s*[A-Za-z_$][\w$]*\.tagName\.toUpperCase\(\)\s*===\s*["']SCRIPT["']\s*&&\s*[A-Za-z_$][\w$]*\.src\s*\|\|\s*new URL\(["'][^"']*["']\s*,\s*document\.baseURI\)\.href/g;

/**
 * Rolldown/esbuild ESM-interop in CommonJS output: the namespace is reassigned
 * through a `__toESM(...)` helper and members are read as `ns.default.join`.
 * nft loses the binding at the reassignment and the member behind `.default`,
 * so `path.join(__dirname, …)` assets go untraced. `normalizeForTrace`
 * rewrites both to the direct forms nft evaluates. The rewrite only affects
 * analysis, and the packaged bytes are untouched.
 */
const CJS_TO_ESM_REASSIGNMENT =
  /\b([A-Za-z_$][\w$]*)\s*=\s*__toESM\(\s*\1\s*(?:,\s*[^)]*)?\)/g;
const CJS_DEFAULT_PATH_MEMBER = /\.default\.(join|resolve)\(/g;

/**
 * Rewrites the stable interop shapes Vite's CommonJS server output emits into
 * the equivalent forms nft's evaluator understands. Returns the input when
 * nothing matches, so every other file is analyzed byte-for-byte as on disk.
 */
export function normalizeForTrace(source: string): string {
  let text = source;
  if (text.includes("pathToFileURL(__filename)")) {
    text = text.replace(CJS_IMPORT_META_URL_SHIM, "$1");
  }
  if (text.includes("__toESM")) {
    text = text
      .replace(CJS_TO_ESM_REASSIGNMENT, "$1 = $1")
      .replace(CJS_DEFAULT_PATH_MEMBER, ".$1(");
  }
  return text;
}

const NORMALIZE_INDICATORS = [
  Buffer.from("pathToFileURL(__filename)"),
  Buffer.from("__toESM"),
];

/**
 * Runtime-asset references read straight off the source text, by their
 * relative string literal alone: `new URL("../client/index.html", <any
 * base>)` and `join(__dirname, "..", "client", "index.html")` (`join` or
 * `resolve`, on any receiver or none). A minifier can rename every identifier
 * and restructure the surrounding expression, but it cannot touch the string
 * literal or `__dirname`. These patterns catch what expression-level
 * evaluation misses once Terser or esbuild has rewritten the interop shims.
 * A literal that resolves to no existing file is not an asset, and a
 * coincidental match only ever adds a real file to the artifact. Each quote
 * style matches its own closer, so a name containing the other quote stays
 * whole.
 */
const RELATIVE_URL_ASSET = /new URL\(\s*(["'`])(\.\.?\/(?:(?!\1)[^\n])+)\1/g;
const DIRNAME_ASSET =
  /\b(?:join|resolve)\s*\(\s*__dirname\s*,\s*((?:(["'`])(?:(?!\2)[^\n])*\2\s*,\s*)*(["'`])(?:(?!\3)[^\n])*\3)\s*\)/g;
const STRING_SEGMENT = /(["'`])((?:(?!\1)[^\n])*)\1/g;
const ASSET_INDICATORS = [Buffer.from("new URL("), Buffer.from("__dirname")];

function collectAssetLiterals(
  filePath: string,
  text: string,
  into: Set<string>,
): void {
  for (const match of text.matchAll(RELATIVE_URL_ASSET)) {
    const literal = match[2];
    if (literal.includes("${")) continue;
    const file = esmSpecifierFile(literal, filePath);
    if (file !== null) into.add(file);
  }
  for (const match of text.matchAll(DIRNAME_ASSET)) {
    const segments = [...match[1].matchAll(STRING_SEGMENT)].map(
      (segment) => segment[2],
    );
    if (segments.some((segment) => segment.includes("${"))) continue;
    const file = path.resolve(path.dirname(filePath), ...segments);
    try {
      if (statSync(file).isFile()) into.add(file);
    } catch {
      // not a file this literal names
    }
  }
}

/**
 * The asset recovery for first-party sources: every string literal that names
 * an existing file is packaged. Literals are collected per file during the
 * trace and resolved together after it, so a directory base one chunk exports
 * (`export const mailRoot = new URL("../client/mail/", import.meta.url)`)
 * serves a bare filename another chunk reads against it, and `manualChunks`
 * or code splitting cannot hide the pair. Bases are discovered iteratively
 * (chained composition like `new URL("index.html", new URL("templates/",
 * client))`), percent-escapes, queries and fragments decode by URL rules, and
 * a bare extensionless literal (`REVISION`) resolves beside its own file and
 * under every discovered base. The scan does not depend on expression shape,
 * because no expression survives minification but the literals do. Existence
 * is the filter, so a match only ever adds a real in-project file to the
 * artifact and cannot break one. The cost is that a string equal to a real
 * file's name (a download file name, say) packages that file.
 */
export interface LiteralSources {
  /** Decoded string literals per first-party source file. */
  files: Map<string, string[]>;
}

export function recordLiteralSources(
  filePath: string,
  text: string,
  sources: LiteralSources,
): void {
  const scan = scanModuleLiterals(text);
  sources.files.set(filePath, [...scan.literals, ...scan.composites]);
}

export function resolveLiteralAssets(
  sources: LiteralSources,
  extraBases: readonly string[] = [],
): {
  files: Set<string>;
  warnings: string[];
} {
  const into = new Set<string>();
  const warnings: string[] = [];
  const kind = new Map<string, "file" | "directory" | "none">();
  // The budget bounds lookups, not discoveries: a large app legitimately
  // references many real directories (one data/ per route), and a cap on
  // discoveries would silently withhold later compositions. Exhausting the
  // budget is reported, so a build that big either packages the file or says
  // what to change.
  let lookupBudget = 200_000;
  const classify = (candidate: string): "file" | "directory" | "none" => {
    const known = kind.get(candidate);
    if (known) return known;
    let result: "file" | "directory" | "none" = "none";
    if (lookupBudget > 0) {
      lookupBudget -= 1;
      try {
        const stat = statSync(candidate);
        result = stat.isFile()
          ? "file"
          : stat.isDirectory()
            ? "directory"
            : "none";
      } catch {
        // nothing at this path
      }
    }
    kind.set(candidate, result);
    return result;
  };
  const resolutions = (base: string, literal: string): string[] => {
    const candidates = [path.resolve(base, literal)];
    // URL semantics where the runtime applies them: queries and fragments
    // are stripped and percent-escapes decode. The URL constructor also
    // treats backslashes as slashes, so a Windows-authored `..\client\`
    // literal resolves on every OS as `new URL(...)` reads it at runtime.
    if (/[?#%\\]/.test(literal)) {
      try {
        const url = new URL(literal, pathToFileURL(path.join(base, "_")));
        url.search = "";
        url.hash = "";
        candidates.push(fileURLToPath(url));
      } catch {
        // not a resolvable URL spelling
      }
    }
    return candidates;
  };
  // Literals are trace-wide: the directory of every recorded source is a
  // base, so one deduplicated pass covers every (literal, base) pair once.
  const directoryLiterals = new Set<string>();
  const fileLiterals = new Set<string>();
  for (const literals of sources.files.values()) {
    for (const literal of literals) {
      if (literal.length === 0 || literal.length > 300) continue;
      const pathish = literal.includes(".") || /[/\\]/.test(literal);
      // A bare word must still look like a filename (`REVISION`), not prose.
      if (!pathish && !/^[\w.-]{1,64}$/.test(literal)) continue;
      fileLiterals.add(literal);
      if (/[/\\]/.test(literal)) directoryLiterals.add(literal);
    }
  }
  const bases = new Set<string>();
  for (const filePath of sources.files.keys()) {
    bases.add(path.dirname(filePath));
  }
  // The runtime working directory is a base in its own right: a bare literal
  // read (`fs.readFile("dist/client/index.html")`) resolves against the
  // process's cwd, not against the directory of the module that reads it
  // (a built SSR module in `dist/server/`, say).
  for (const base of extraBases) bases.add(base);
  // Worklist: every discovered directory is itself a base for every
  // directory literal, each pair visited once.
  const frontier = [...bases];
  while (frontier.length > 0 && lookupBudget > 0) {
    const base = frontier.pop()!;
    for (const literal of directoryLiterals) {
      for (const candidate of resolutions(base, literal)) {
        if (classify(candidate) === "directory" && !bases.has(candidate)) {
          bases.add(candidate);
          frontier.push(candidate);
        }
      }
    }
  }
  for (const literal of fileLiterals) {
    for (const base of bases) {
      for (const candidate of resolutions(base, literal)) {
        if (classify(candidate) === "file") into.add(candidate);
      }
    }
  }
  if (lookupBudget <= 0) {
    warnings.push(
      'The literal-asset scan hit its lookup budget before finishing, so files read through composed directory URLs may be missing from the package. Prefer a single relative literal per read (new URL("./data/tariff.csv", import.meta.url)), or verify the packaged output.',
    );
  }
  return { files: into, warnings };
}

const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
};

// After one of these words a `/` opens a regex literal, not a division.
const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "case",
  "do",
  "else",
  "yield",
  "await",
  "throw",
]);

/** One pass over a module's source: its string literals and compositions. */
export interface ModuleLiteralScan {
  /** Every decoded static string literal. */
  literals: string[];
  /**
   * Statically known path segments of ordinary `join`/`resolve` calls,
   * joined: `join(clientDir, "invoices", "receipt.hbs")` contributes
   * `invoices/receipt.hbs`, which then resolves against every discovered base
   * like a literal spelled that way. Only consecutive literal arguments
   * compose. An argument that is anything but one string literal (a variable,
   * a nested call such as `getClientDir()`, a template with an expression)
   * splits the run, since the segments around it do not form one path.
   * Escape sequences (a minifier's Unicode escapes under `ascii_only`) decode
   * to the characters the runtime joins.
   */
  composites: string[];
}

/** Every static string literal in a JavaScript source, escapes decoded. */
export function extractStringLiterals(text: string): string[] {
  return scanModuleLiterals(text).literals;
}

/**
 * Every static string literal in a JavaScript source, escapes decoded, plus
 * the composed `join`/`resolve` segments the same token stream spells. A
 * template literal counts only while it has no `${`. Its expressions are
 * lexed normally, so literals inside them are still seen. Comments and regex
 * literals are skipped so their quote characters cannot derail the scan.
 * When a division/regex ambiguity is misjudged, the fallout is a garbled
 * literal that resolves to no file, never a wrong inclusion. Compositions
 * ride the same lexer rather than a second text matcher, so a path spelled in
 * a comment is never composed, and an argument list survives parentheses in a
 * nested call or a quoted file name.
 */
export function scanModuleLiterals(text: string): ModuleLiteralScan {
  const literals: string[] = [];
  const composites: string[] = [];
  // One open `join(`/`resolve(` call per entry, innermost last. An argument
  // is pure while its only token is one closed string literal. Anything else
  // (an identifier, a nested call, an expression template) makes it dynamic,
  // splitting the run of consecutive literal segments.
  interface CallFrame {
    /** Paren depth inside the call beyond its own opener. */
    nesting: number;
    /** The current argument's sole string literal, while it stays pure. */
    argLiteral: string | null;
    /** The current argument holds anything besides one string literal. */
    argDynamic: boolean;
    /** The run of consecutive pure-literal arguments so far. */
    run: string[];
    /**
     * A template expression's absorber: it swallows the commas and strings of
     * a `${…}` so a sequence expression inside one cannot pose as arguments
     * of the surrounding call, and it never emits a composition itself.
     */
    muted?: boolean;
  }
  const frames: CallFrame[] = [];
  const openFrame = (muted?: boolean): void => {
    frames.push({
      nesting: 0,
      argLiteral: null,
      argDynamic: false,
      run: [],
      ...(muted ? { muted } : {}),
    });
  };
  const closeTemplateFrames = (): void => {
    while (frames.length > 0) {
      const muted = frames[frames.length - 1].muted === true;
      frames.pop();
      if (muted) return;
    }
  };
  const markDynamic = (): void => {
    const frame = frames[frames.length - 1];
    if (frame && frame.nesting === 0) frame.argDynamic = true;
  };
  const flushRun = (frame: CallFrame): void => {
    if (!frame.muted && frame.run.length >= 2) {
      composites.push(frame.run.join("/"));
    }
    frame.run = [];
  };
  const finishArg = (frame: CallFrame): void => {
    if (!frame.argDynamic && frame.argLiteral !== null) {
      frame.run.push(frame.argLiteral);
    } else {
      flushRun(frame);
    }
    frame.argLiteral = null;
    frame.argDynamic = false;
  };
  // Template nesting: each entry is the brace depth of one `${` expression.
  const templateDepths: number[] = [];
  let last = "";
  let word = "";
  let previousRaw = "";
  let i = 0;
  const readEscape = (): string | null => {
    // Called at the backslash. Returns the decoded character, or null for a
    // line continuation, and advances i past the escape.
    i += 1;
    const c = text[i];
    if (c === undefined) {
      i += 1;
      return "";
    }
    if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") {
      if (c === "\r" && text[i + 1] === "\n") i += 1;
      i += 1;
      return null;
    }
    if (c === "x") {
      const hex = text.slice(i + 1, i + 3);
      i += 3;
      return /^[0-9a-fA-F]{2}$/.test(hex)
        ? String.fromCharCode(parseInt(hex, 16))
        : "";
    }
    if (c === "u") {
      if (text[i + 1] === "{") {
        const end = text.indexOf("}", i + 2);
        if (end === -1) {
          i += 2;
          return "";
        }
        const hex = text.slice(i + 2, end);
        i = end + 1;
        return /^[0-9a-fA-F]+$/.test(hex) && parseInt(hex, 16) <= 0x10ffff
          ? String.fromCodePoint(parseInt(hex, 16))
          : "";
      }
      const hex = text.slice(i + 1, i + 5);
      i += 5;
      return /^[0-9a-fA-F]{4}$/.test(hex)
        ? String.fromCharCode(parseInt(hex, 16))
        : "";
    }
    i += 1;
    return SIMPLE_ESCAPES[c] ?? c;
  };
  // Reads string content starting at i (just past the opening quote, or at a
  // template's resume point), stopping at the matching closer, a template's
  // `${`, or a break that leaves the literal unusable.
  const readStringBody = (
    quote: string,
  ): { value: string; end: "close" | "expr" | "broken" } => {
    let value = "";
    while (i < text.length) {
      const c = text[i];
      if (c === quote) {
        i += 1;
        return { value, end: "close" };
      }
      if (c === "\\") {
        const decoded = readEscape();
        if (decoded !== null) value += decoded;
        continue;
      }
      if (quote === "`" && c === "$" && text[i + 1] === "{") {
        i += 2;
        return { value, end: "expr" };
      }
      if (quote !== "`" && (c === "\n" || c === "\r")) {
        return { value, end: "broken" };
      }
      value += c;
      i += 1;
    }
    return { value, end: "broken" };
  };
  const skipRegex = () => {
    // At the opening slash: skip to its unescaped closer, honoring character
    // classes where a `/` is literal.
    i += 1;
    let inClass = false;
    while (i < text.length) {
      const c = text[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      else if (c === "\n") break;
      i += 1;
    }
    i += 1;
  };
  const startsRegex = (): boolean => {
    if (last === "") return true;
    if (/[A-Za-z0-9_$]/.test(last)) return REGEX_PREFIX_KEYWORDS.has(word);
    return !")]".includes(last) && last !== '"' && last !== "'" && last !== "`";
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i += 1;
      const { value, end } = readStringBody(c);
      if (end === "close") literals.push(value);
      const frame = frames[frames.length - 1];
      if (frame && frame.nesting === 0) {
        if (end === "close" && frame.argLiteral === null && !frame.argDynamic) {
          frame.argLiteral = value;
        } else {
          frame.argDynamic = true;
        }
      }
      previousRaw = c;
      word = "";
      if (c === "`" && end === "expr") {
        templateDepths.push(0);
        openFrame(true);
        last = "(";
      } else {
        last = c;
      }
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (c === "/" && startsRegex()) {
      skipRegex();
      markDynamic();
      last = "/";
      word = "";
      previousRaw = "/";
      continue;
    }
    if (templateDepths.length > 0) {
      const top = templateDepths.length - 1;
      if (c === "{") {
        templateDepths[top] += 1;
      } else if (c === "}") {
        if (templateDepths[top] === 0) {
          // The `${` closes and the template resumes. Its value is dynamic and
          // discarded, but literals in any further `${` are still collected.
          templateDepths.pop();
          closeTemplateFrames();
          i += 1;
          const { end } = readStringBody("`");
          if (end === "expr") {
            templateDepths.push(0);
            openFrame(true);
          }
          last = "`";
          word = "";
          previousRaw = "`";
          continue;
        }
        templateDepths[top] -= 1;
      }
    }
    if (c === "(") {
      // Either the opener of a tracked `join`/`resolve` call (the word just
      // lexed is its callee) or a nested expression inside the current
      // argument. Either way the current argument becomes dynamic.
      if (word === "join" || word === "resolve") {
        markDynamic();
        openFrame();
      } else if (frames.length > 0) {
        markDynamic();
        frames[frames.length - 1].nesting += 1;
      }
    } else if (c === ")") {
      const frame = frames[frames.length - 1];
      if (frame) {
        if (frame.nesting === 0) {
          finishArg(frame);
          flushRun(frame);
          frames.pop();
        } else {
          frame.nesting -= 1;
        }
      }
    } else if (c === ",") {
      const frame = frames[frames.length - 1];
      if (frame && frame.nesting === 0) finishArg(frame);
    } else if (!/\s/.test(c)) {
      markDynamic();
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      word = /[A-Za-z0-9_$]/.test(previousRaw) ? word + c : c;
    } else if (!/\s/.test(c)) {
      word = "";
    }
    if (!/\s/.test(c)) last = c;
    previousRaw = c;
    i += 1;
  }
  return { literals, composites };
}

/**
 * The file a relative ESM specifier names under Node's URL semantics, or null
 * when it does not resolve to an existing file that way (then nft's own lookup
 * stays authoritative).
 */
function esmSpecifierFile(id: string, parent: string): string | null {
  let resolved: string;
  try {
    const url = new URL(id, pathToFileURL(parent));
    url.search = "";
    url.hash = "";
    resolved = fileURLToPath(url);
  } catch {
    return null;
  }
  try {
    return statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Project-relative POSIX paths of every `package.json` from the entry's own
 * directory up to (and including) the project root. Only paths that stay inside
 * the project are returned; existence is not checked here, since the copy walk
 * simply skips a member that has no corresponding file.
 */
function packageJsonChain(
  projectRoot: string,
  absoluteEntry: string,
): string[] {
  const root = path.resolve(projectRoot);
  const chain: string[] = [];
  let directory = path.dirname(path.resolve(absoluteEntry));

  for (;;) {
    const relativeDir = path.relative(root, directory);
    if (relativeDir.startsWith("..") || path.isAbsolute(relativeDir)) {
      break;
    }
    const manifest = path.posix.join(
      relativeDir.split(path.sep).join(path.posix.sep),
      "package.json",
    );
    chain.push(manifest.replace(/^\.\//, ""));

    if (directory === root) {
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }

  return chain;
}

/**
 * The user conditions the compute's Node runtime resolves `exports`/`imports`
 * maps with, beyond the structural `import`/`require`/`default` handling.
 * Node enables `node` and `node-addons` by default, so a package listing a
 * `node-addons` branch serves that branch at runtime and the trace must
 * select the same one. The list sets membership only: the package's declared
 * key order still picks the branch, as it does in Node.
 */
const NODE_RUNTIME_CONDITIONS = ["node", "node-addons"];

/**
 * Traces the runtime dependency closure of `entrypoint` with `@vercel/nft`.
 *
 * nft statically walks `require`/`import` (including `require("x")` where `x`
 * is a string literal, JSON imports, and `.node` native addons referenced with
 * a literal path) starting from the entry, and returns every file reachable
 * that way. This is exactly the set a self-contained compute needs — the whole
 * point of tracing instead of copying `node_modules` wholesale is that an
 * install typically carries far more than one entry actually loads.
 *
 * Scope: `base` is pinned to the project root and the returned set is filtered
 * to paths inside it. A dependency symlinked outside the project surfaces in
 * nft's list only as the in-project *link* path, never as an escaping `../`
 * target, so the caller's existing symlink-containment guard remains the sole
 * authority on whether that link is allowed — this function never widens it.
 *
 * Limitation, surfaced not hidden: nft cannot see a truly dynamic
 * `require(variable)` or a path built at runtime. Files reached only that way
 * are absent from the result. `warnings` carries nft's own notes about such
 * unresolved references so the caller can tell the customer which module to
 * make static or include explicitly.
 */
export async function traceProjectDependencies(
  projectRoot: string,
  entrypoint: string,
  runtimeConditions?: readonly string[],
  workingDirectory?: string,
  runtimeConditionGroups?: readonly (readonly string[])[],
): Promise<TraceResult> {
  const absoluteEntry = path.resolve(projectRoot, entrypoint);
  // Where the packaged application starts (the launcher moves there before
  // any application code runs). `process.cwd()` joins, `path.resolve` calls
  // and bare relative reads all resolve against it at runtime, so the trace
  // resolves them the same way. The project root remains the containment
  // boundary for the closure itself.
  const applicationCwd = workingDirectory
    ? path.join(projectRoot, ...workingDirectory.split("/"))
    : projectRoot;
  const literalAssets = new Set<string>();
  const literalSources: LiteralSources = { files: new Map() };

  // Every condition set a supported Node runtime can run this compute with:
  // Node's defaults (`node` + `node-addons`), the same with add-ons disabled
  // (`--no-addons`), and, when the deployment declares extra conditions, each
  // of those with every combination of the extras. The runtime may launch
  // with any subset of the declared `--conditions` flags, and a package's
  // export map can select a different branch for each subset. Each specifier
  // resolves under every set and the artifact carries the union, so no
  // runtime flag combination can select a branch the trace left out. Beyond
  // five extras the enumeration would double per condition, so the trace
  // covers the combinations of the declared condition sets (below) or else
  // the full set and none, and says so.
  const extras = [
    ...new Set(
      (runtimeConditions ?? []).filter(
        (condition) =>
          !NODE_RUNTIME_CONDITIONS.includes(condition) &&
          condition !== "default" &&
          condition !== "import" &&
          condition !== "require" &&
          // Structural: the trace's moduleSyncCatchall already widens it.
          condition !== "module-sync",
      ),
    ),
  ];
  let subsets: string[][] = [[]];
  let subsetWarning: string | null = null;
  const extrasSet = new Set(extras);
  // Each contributor's own declared set, filtered to the extras and deduped:
  // the configurations a runtime is launched with.
  const groups = [
    ...new Map(
      (runtimeConditionGroups ?? [])
        .map((group) => [
          ...new Set(group.filter((condition) => extrasSet.has(condition))),
        ])
        .filter((group) => group.length > 0)
        .map((group) => [group.slice().sort().join("\0"), group] as const),
    ).values(),
  ];
  if (extras.length <= 5) {
    for (const extra of extras) {
      subsets.push(...subsets.map((subset) => [...subset, extra]));
    }
    subsets.sort((a, b) => b.length - a.length);
  } else if (groups.length > 0 && groups.length <= 5) {
    // Too many flags for full enumeration, but the union came from a handful
    // of declared sets: cover every combination of those sets (a runtime is
    // launched with a contributor's declaration, or several together), plus
    // the full union and none.
    let combinations: string[][] = [[]];
    for (const group of groups) {
      combinations.push(
        ...combinations.map((combination) => [
          ...new Set([...combination, ...group]),
        ]),
      );
    }
    combinations.push(extras);
    const seen = new Set<string>();
    subsets = [];
    for (const combination of combinations.sort(
      (a, b) => b.length - a.length,
    )) {
      const key = combination.slice().sort().join("\0");
      if (seen.has(key)) continue;
      seen.add(key);
      subsets.push(combination);
    }
    subsetWarning =
      `The deployment declares ${extras.length} extra runtime conditions (${extras.join(", ")}). ` +
      "The artifact covers every combination of the declared condition sets, not every flag combination. " +
      "Start the runtime with a declared set (or several together), or declare at most five conditions.";
  } else {
    subsets = [extras, []];
    subsetWarning =
      `The deployment declares ${extras.length} extra runtime conditions (${extras.join(", ")}). ` +
      "The artifact covers running with all of them and with none, not every combination. " +
      "Start the runtime with the complete declared set, or declare at most five conditions.";
  }
  const conditionSets: string[][] = [];
  for (const subset of subsets) {
    for (const base of [NODE_RUNTIME_CONDITIONS, ["node"]]) {
      const set = [...base, ...subset];
      if (!conditionSets.some((seen) => seen.join("\0") === set.join("\0"))) {
        conditionSets.push(set);
      }
    }
  }
  // The per-set resolution swaps the shared job's condition set, so the
  // swaps are serialized: nft may issue resolves concurrently, and a sibling
  // mid-await must never observe another call's set.
  let resolveTurn: Promise<unknown> = Promise.resolve();
  const resolveUnderEachSet = (
    id: string,
    parent: string,
    job: { conditions: string[] },
    cjsResolve: boolean,
  ): Promise<string | string[]> => {
    const run = resolveTurn.then(async () => {
      const paths = new Set<string>();
      let firstError: unknown;
      let resolvedAny = false;
      for (const set of conditionSets) {
        const saved = job.conditions;
        job.conditions = set;
        try {
          const resolved = await nftResolve(
            id,
            parent,
            job as Parameters<typeof nftResolve>[2],
            cjsResolve,
          );
          resolvedAny = true;
          for (const one of Array.isArray(resolved) ? resolved : [resolved]) {
            paths.add(one);
          }
        } catch (error) {
          firstError ??= error;
        } finally {
          job.conditions = saved;
        }
      }
      // A package that resolves under some runtime flags is packaged. Only a
      // specifier that no set resolves fails, with the primary set's error.
      if (!resolvedAny) throw firstError;
      const list = [...paths];
      return list.length === 1 ? list[0] : list;
    });
    resolveTurn = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const traced = await nodeFileTrace([absoluteEntry], {
    base: projectRoot,
    // Trace exactly what the entry loads. Production-only pruning of the
    // graph is deliberately NOT applied here: the customer's build already
    // decided what the entrypoint imports, and second-guessing it risks
    // dropping a legitimately-required module.
    processCwd: applicationCwd,
    // Both flags match the option set Next's `collect-build-traces` and
    // Vercel's own Node builder pass, and both only ever WIDEN the closure.
    // `mixedModules` traces a file that mixes `require` and `import`.
    // `moduleSyncCatchall` is the load-bearing one: nft takes a package's
    // `module-sync` export branch when `nodeSupportsModuleSync ||
    // moduleSyncCatchall`, and `nodeSupportsModuleSync` reads the BUILDER's
    // Node major (>= 22), not the runtime's. Without the flag the same app
    // traces differently on a Node 20 builder (allowed by the supported engines range) than on
    // Node 22+, and it is the Node 22+ closure that matches how the deployed
    // runtime resolves — a build-host-dependent bundle that fails only once
    // deployed. With it, the branch is traced on every builder.
    mixedModules: true,
    moduleSyncCatchall: true,
    readFile: async (filePath) => {
      const source = await fsPromises.readFile(filePath);
      // First-party sources get the shape-independent literal scan, because
      // they are the files where a minified asset read lives. Dependency
      // sources keep the cheap byte-probed narrow scan. Their assets resolve
      // through nft's own package heuristics, and a blanket literal sweep over
      // every installed module would pull in coincidental files for no gain.
      const firstParty =
        SOURCE_FILE.test(filePath) &&
        !filePath.split(path.sep).includes("node_modules");
      const normalize = NORMALIZE_INDICATORS.some((indicator) =>
        source.includes(indicator),
      );
      const scanAssets =
        firstParty ||
        (SOURCE_FILE.test(filePath) &&
          ASSET_INDICATORS.some((indicator) => source.includes(indicator)));
      if (!normalize && !scanAssets) return source;
      const text = source.toString("utf8");
      if (scanAssets) {
        collectAssetLiterals(filePath, text, literalAssets);
        // Recorded here, resolved together after the trace: a directory base
        // one chunk declares serves the file names every other chunk reads.
        if (firstParty) recordLiteralSources(filePath, text, literalSources);
      }
      return normalize ? normalizeForTrace(text) : source;
    },
    resolve: async (id, parent, job, cjsResolve) => {
      // An ES module resolves a relative specifier as a URL: query and
      // fragment stripped, percent-escapes decoded, naming a file exactly.
      // nft looks the raw text up on disk, so `./render.js?v=1` and
      // `./my%20module.mjs` would miss and the file would be silently left
      // out of the artifact. This hook resolves them the way the runtime
      // does. CJS `require()` keeps its literal lookup.
      if (!cjsResolve && /^\.\.?\//.test(id) && /[?#%]/.test(id)) {
        const file = esmSpecifierFile(id, parent);
        if (file !== null) return file;
      }
      try {
        return await resolveUnderEachSet(id, parent, job, cjsResolve);
      } catch (error) {
        if (isUninstalledPackage(id, parent)) {
          return [];
        }
        throw error;
      }
    },
    // The primary runtime's own set, for any resolution that does not pass
    // through the hook. The hook unions every reachable set per specifier.
    conditions: conditionSets[0],
  });

  const files = new Set<string>();

  // The entry itself is always required, even in the degenerate case where nft
  // returns nothing (e.g. a zero-import server file).
  files.add(toPosixRelative(projectRoot, absoluteEntry));

  for (const relative of traced.fileList) {
    // nft yields base-relative POSIX paths already; normalize defensively and
    // drop anything that escapes the project root. An escaping entry can only
    // come from a symlink target, which the copy walk handles through its own
    // containment guard rather than by materializing the outside path here.
    const normalized = relative.split(path.sep).join(path.posix.sep);
    if (normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
      continue;
    }
    files.add(normalized);
  }

  // Assets named by relative string literals in analyzed sources, which
  // survive any minifier even when the surrounding expression defeats static
  // evaluation. Project-contained files only, like the trace itself.
  const literalResolution = resolveLiteralAssets(literalSources, [
    applicationCwd,
  ]);
  for (const asset of literalResolution.files) {
    literalAssets.add(asset);
  }
  for (const asset of literalAssets) {
    const normalized = toPosixRelative(projectRoot, asset);
    if (normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
      continue;
    }
    files.add(normalized);
  }

  // Always package every `package.json` from the entry's directory up to the
  // project root. nft omits them for a `.mjs`/`.cjs` entry (its module system
  // is fixed by extension, so the manifest is not needed to *resolve* it), but
  // the emitter reads the nearest manifest to decide the compute's module
  // system and to avoid overwriting the customer's real manifest with a
  // synthetic one. Dropping it would change `type`-governed `.js` resolution
  // and discard a manifest the app may read at runtime.
  for (const manifest of packageJsonChain(projectRoot, absoluteEntry)) {
    files.add(manifest);
  }

  const warnings: string[] = [...literalResolution.warnings];
  if (subsetWarning !== null) warnings.push(subsetWarning);
  const parseFailures: string[] = [];
  for (const warning of traced.warnings) {
    const message =
      warning instanceof Error ? warning.message : String(warning);
    const parsed = PARSE_FAILURE.exec(message);
    if (parsed && SOURCE_FILE.test(parsed[1])) {
      parseFailures.push(parsed[1]);
    } else if (!SCRIPT_PARSE_NOTE.test(message)) {
      warnings.push(message);
    }
  }
  if (parseFailures.length > 0) {
    throw parseFailureError(projectRoot, parseFailures);
  }

  return { files, warnings };
}
