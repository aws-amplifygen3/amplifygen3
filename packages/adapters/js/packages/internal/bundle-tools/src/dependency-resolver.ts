import path from "path";
import fs from "fs";

export interface PackageJson {
  name?: string;
  type?: "module" | "commonjs";
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  files?: string[];
  main?: string;
  bin?: string | Record<string, string>;
}

export interface CopyDepsOptions {
  searchRoots: string[];
  destNodeModules: string;
  /**
   * Packages never copied, even when reached transitively. A predicate
   * receives the package name (`foo` or `@scope/foo`). Their dependencies are
   * not followed either: a consumer's `npm install` provides them.
   */
  exclude?: (name: string) => boolean;
  /**
   * `"copy"` (default) duplicates file contents. `"link"` hardlinks each file
   * to its source instead: no data is copied and the link has no realpath of
   * its own, so unlike a symlink it cannot lead module resolution back to the
   * source tree. For a throwaway layout that must mirror an install without
   * paying for it. Falls back to copying across filesystems.
   */
  mode?: "copy" | "link";
}

/**
 * Copies the published files of a package directory, honoring `filter`, with
 * symlinks resolved to their targets. In `"link"` mode every file is hardlinked
 * to the resolved source rather than copied.
 */
export function copyPublishedTree(
  source: string,
  dest: string,
  filter: (p: string) => boolean,
  mode: "copy" | "link" = "copy",
): void {
  if (mode === "copy") {
    fs.cpSync(source, dest, { filter, recursive: true, dereference: true });
    return;
  }
  const visit = (from: string, to: string): void => {
    if (!filter(from)) return;
    const stat = fs.statSync(from); // follows symlinks
    if (stat.isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      for (const entry of fs.readdirSync(from)) {
        visit(path.join(from, entry), path.join(to, entry));
      }
      return;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // A path can be reached twice (a package's own nested node_modules, then
    // the same dependency again via the transitive walk); `cpSync` overwrites,
    // so this does too.
    fs.rmSync(to, { force: true });
    const real = fs.realpathSync(from);
    try {
      fs.linkSync(real, to);
    } catch (error) {
      // EXDEV: different filesystem; EPERM: filesystem without hardlinks.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EXDEV" && code !== "EPERM") throw error;
      fs.copyFileSync(real, to);
    }
  };
  visit(source, dest);
}

/**
 * Packages with native, platform-specific binaries that are never vendored.
 * Each adapter that reaches one declares it as a direct dependency (esbuild;
 * @ast-grep/napi for the Next.js adapter via OpenNext), so every install
 * strategy places it where the bundle resolves it. A vendored copy would match
 * only the platform that built it, and esbuild refuses a binary of a version
 * other than its own.
 *
 * The declarations are in lockstep with @opennextjs/aws, whose vendored copy
 * resolves them from the consumer root: esbuild at OpenNext's exact pin,
 * @ast-grep/napi at OpenNext's range. One copy dedupes only while they agree,
 * so an OpenNext upgrade must move both (see packages/nextjs/package.json).
 */
export function isPlatformBinaryPackage(name: string): boolean {
  return (
    name === "esbuild" ||
    name.startsWith("@esbuild/") ||
    name.startsWith("@ast-grep/")
  );
}

export function readPackageJson(dir: string): PackageJson | null {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    ) as PackageJson;
  } catch {
    return null;
  }
}

export function resolvePackage(
  pkg: string,
  searchRoots: string[],
): string | null {
  for (const root of searchRoots) {
    const candidate = path.join(root, "node_modules", pkg);
    try {
      return fs.realpathSync(candidate);
    } catch {
      // not found at this location
    }
  }
  return null;
}

/**
 * npm `files` matching: entries are anchored at the package root, `*` and `?`
 * stay within one path segment, `**` crosses segments, and an entry that
 * matches a directory includes everything under it. `!entry` removes earlier
 * matches. (Unlike .gitignore, a bare name such as `LICENSE` or `*.js` matches
 * only at the root — verified against `npm pack`.)
 */
function segmentToRegExp(segment: string): string {
  let out = "";
  for (const c of segment) {
    if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (/[.+^${}()|[\]\\]/.test(c)) out += `\\${c}`;
    else out += c;
  }
  return out;
}

/** Regex matching a path equal to, or nested under, something `glob` names. */
function globToRegExp(glob: string): RegExp {
  const parts = glob.split("/").map((s) => (s === "**" ? "\u0000" : s));
  let src = "";
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === "\u0000") {
      src += i === parts.length - 1 ? ".*" : "(?:[^/]+/)*";
      continue;
    }
    src += segmentToRegExp(p);
    if (i < parts.length - 1) src += "/";
  }
  return new RegExp(`^${src}(?:/.*)?$`);
}

/**
 * Regex matching a DIRECTORY path under which `glob` could still match
 * something: the glob truncated to the directory's depth.
 */
function globPrefixRegExp(glob: string): RegExp {
  const parts = glob.split("/");
  const alternatives: string[] = [];
  for (let depth = 1; depth < parts.length; depth++) {
    const head = parts.slice(0, depth);
    if (head.includes("**")) {
      // Once `**` is reached any depth may follow, but only under the literal
      // segments before it: `a/**/b` descends into `a/`, not into `src/`.
      const prefix = head
        .slice(0, head.indexOf("**"))
        .map(segmentToRegExp)
        .join("/");
      alternatives.push(prefix ? `${prefix}/.*` : ".*");
      break;
    }
    alternatives.push(head.map(segmentToRegExp).join("/"));
  }
  return new RegExp(`^(?:${alternatives.join("|")})$`);
}

interface FilesRule {
  negate: boolean;
  match: RegExp;
  prefix: RegExp;
}

function compileFilesAllowList(
  files: readonly string[],
): (rel: string, isDir: boolean) => boolean {
  const rules: FilesRule[] = files.map((entry) => {
    const negate = entry.startsWith("!");
    let glob = (negate ? entry.slice(1) : entry)
      .replace(/^\.\//, "")
      .replace(/^\/+/, "")
      .replace(/\/+$/, "");
    return {
      negate,
      match: globToRegExp(glob),
      prefix: globPrefixRegExp(glob),
    };
  });
  return (rel: string, isDir: boolean): boolean => {
    let included = false;
    let descendable = false;
    for (const r of rules) {
      if (r.match.test(rel)) included = !r.negate;
      else if (!r.negate && isDir && r.prefix.test(rel)) descendable = true;
    }
    return included || (isDir && descendable);
  };
}

/**
 * Directory entries never vendored, regardless of a package's `files`: the
 * VCS metadata npm itself always drops from a tarball, plus two of our own.
 * `.bin` because its shims point outside the bundle; `prebuilds` because it
 * holds native addons for the Bare runtime on every platform (`archiver` →
 * `tar-stream` → `bare-fs`, 3.5 MB of Android/iOS/Windows/macOS binaries that
 * Node never loads). A package's nested `node_modules` is handled separately —
 * see `nestedDependencyFilter`.
 */
export const ALWAYS_SKIPPED_ENTRIES = new Set([
  ".bin",
  "prebuilds",
  ".git",
  ".svn",
  ".hg",
  "CVS",
]);

/**
 * Development-only directories dropped from a package that declares no
 * `files`. npm would ship them, but nothing at runtime loads them. A package
 * that does declare `files` has said what it publishes; that list wins, so a
 * dependency whose runtime code sits under e.g. `test/` (lazystream) is kept.
 */
export const DEVELOPMENT_ENTRIES = new Set([
  ".github",
  ".changeset",
  "test",
  "tests",
  "__tests__",
  "__snapshots__",
  "coverage",
  ".vscode",
]);

/** Files npm always includes, even when `files` omits them. */
const ALWAYS_INCLUDED_FILES =
  /^(package\.json|README(\..*)?|LICEN[CS]E(\..*)?|NOTICE(\..*)?)$/i;

/** File names that are never useful at runtime. */
export const SKIPPED_FILE_PATTERNS = [
  /\.map$/,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /^tsconfig(\..*)?\.json$/,
  /^\.npmignore$/,
  /^\.gitignore$/,
  /^\.eslintrc(\..*)?$/,
  /^\.prettierrc(\..*)?$/,
];

function readVersion(dir: string): string | undefined {
  try {
    return (
      JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
        version?: string;
      }
    ).version;
  } catch {
    return undefined;
  }
}

/** Package name (`foo` or `@scope/foo`) from a `node_modules`-relative path. */
function nestedPackageName(rel: string[]): string | undefined {
  if (rel.length === 0) return undefined;
  if (rel[0].startsWith("@")) {
    return rel.length >= 2 ? `${rel[0]}/${rel[1]}` : undefined;
  }
  return rel[0];
}

/**
 * Decides whether a path under a package's own `node_modules/` is kept.
 *
 * npm nests a dependency under a package only when the flat level holds a
 * different version (`path-scurry/node_modules/minipass@7` beside a root
 * `minipass@4`). That nesting is what makes Node resolve the right one, so it
 * must survive the copy. A nested copy whose version matches the one that will
 * sit at the flat level is a plain duplicate and is dropped.
 */
function nestedDependencyFilter(
  pkgRoot: string,
  searchRoots: readonly string[],
  exclude?: (name: string) => boolean,
): (segments: string[]) => boolean {
  const decisions = new Map<string, boolean>();
  const keepPackage = (name: string): boolean => {
    let keep = decisions.get(name);
    if (keep === undefined) {
      if (exclude?.(name)) {
        decisions.set(name, false);
        return false;
      }
      const nestedVersion = readVersion(
        path.join(pkgRoot, "node_modules", name),
      );
      const flat = resolvePackage(name, [...searchRoots]);
      const flatVersion = flat ? readVersion(flat) : undefined;
      keep = nestedVersion !== undefined && nestedVersion !== flatVersion;
      decisions.set(name, keep);
    }
    return keep;
  };
  /** Package names found directly under `dir` (one scope level deep). */
  const packagesUnder = (dir: string): string[] => {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return [];
    }
    return entries.flatMap((e) => {
      if (e.startsWith(".")) return [];
      if (!e.startsWith("@")) return [e];
      try {
        return fs.readdirSync(path.join(dir, e)).map((s) => `${e}/${s}`);
      } catch {
        return [];
      }
    });
  };
  return (segments: string[]): boolean => {
    const idx = segments.indexOf("node_modules");
    const rel = segments.slice(idx + 1);
    const name = nestedPackageName(rel);
    if (name) return keepPackage(name);
    // The `node_modules` dir itself, or a scope dir inside it: admit only if a
    // package it leads to is kept.
    const nodeModulesDir = path.join(pkgRoot, ...segments.slice(0, idx + 1));
    const scope = rel[0]; // undefined for the node_modules dir itself
    return packagesUnder(nodeModulesDir)
      .filter((n) => scope === undefined || n.startsWith(`${scope}/`))
      .some(keepPackage);
  };
}

/**
 * True when `segments` (relative to `pkgRoot`, starting with `node_modules`)
 * points into a development-only directory of a nested package that declares
 * no `files`. Nested packages are rare and small, so the manifest lookup per
 * path is acceptable.
 */
function isDevelopmentPathInNested(
  pkgRoot: string,
  segments: string[],
): boolean {
  // Locate the innermost package root: the segment after `node_modules`
  // (two segments for a scoped name).
  const idx = segments.lastIndexOf("node_modules");
  const rel = segments.slice(idx + 1);
  const nameLen = rel[0]?.startsWith("@") ? 2 : 1;
  if (rel.length <= nameLen) return false;
  const inner = rel.slice(nameLen);
  if (!inner.some((s) => DEVELOPMENT_ENTRIES.has(s))) return false;
  const nestedRoot = path.join(
    pkgRoot,
    ...segments.slice(0, idx + 1 + nameLen),
  );
  return !readPackageJson(nestedRoot)?.files;
}

/**
 * Builds a `fs.cpSync` filter that copies only what `npm pack` of `pkgRoot`
 * would publish.
 *
 * Without this, a workspace package resolved through its symlink is copied in
 * full — its `src/`, `test/`, tsconfigs and nested `node_modules` — and the
 * dependency it in turn vendors is duplicated. With a `files` allow-list the
 * filter admits only paths that list matches, using npm's glob semantics (plus
 * `package.json`, README and license, which npm always ships); without one it
 * admits everything except VCS metadata and development-only directories.
 * Source maps, `*.test.*` files and editor/build configs are excluded in both
 * cases. Nested
 * `node_modules` entries are kept only when they pin a version different from
 * the flat level (see `nestedDependencyFilter`), and never when `exclude`
 * names them.
 */
export function publishedFileFilter(
  pkgRoot: string,
  searchRoots: readonly string[] = [],
  exclude?: (name: string) => boolean,
): (p: string) => boolean {
  const manifest = readPackageJson(pkgRoot);
  const files = manifest?.files;
  const allowed = files ? compileFilesAllowList(files) : null;
  const nested = nestedDependencyFilter(pkgRoot, searchRoots, exclude);
  // npm ships `main` and every `bin` target even when `files` omits them.
  const pinned = new Set<string>();
  if (allowed) {
    const bins =
      typeof manifest?.bin === "string"
        ? [manifest.bin]
        : Object.values(manifest?.bin ?? {});
    for (const f of [manifest?.main, ...bins]) {
      if (typeof f === "string") {
        pinned.add(f.replace(/^\.\//, ""));
      }
    }
  }

  return (source: string): boolean => {
    const rel = path.relative(pkgRoot, source);
    if (rel === "") return true;
    const segments = rel.split(path.sep);
    const top = segments[0];
    const base = segments[segments.length - 1];

    if (segments.some((s) => ALWAYS_SKIPPED_ENTRIES.has(s))) return false;
    if (SKIPPED_FILE_PATTERNS.some((re) => re.test(base))) return false;
    if (top === "node_modules") {
      if (!nested(segments)) return false;
      // Inside a kept nested package, apply the same development-directory
      // rule relative to that package, honoring its own `files` if declared.
      return !isDevelopmentPathInNested(pkgRoot, segments);
    }
    if (!allowed && segments.some((s) => DEVELOPMENT_ENTRIES.has(s))) {
      return false;
    }
    if (allowed) {
      if (segments.length === 1 && ALWAYS_INCLUDED_FILES.test(top)) return true;
      const posixRel = segments.join("/");
      if (pinned.has(posixRel)) return true;
      // A directory on the way to a pinned file must be admitted too.
      for (const p of pinned) if (p.startsWith(`${posixRel}/`)) return true;
      let isDir = false;
      try {
        isDir = fs.statSync(source).isDirectory();
      } catch {
        return false;
      }
      return allowed(segments.join("/"), isDir);
    }
    return true;
  };
}

export function copyPackageWithDeps(
  names: string[],
  options: CopyDepsOptions,
): Set<string> {
  const visited = new Set<string>();
  const copied = new Set<string>();

  function copyPkg(name: string): void {
    if (visited.has(name)) return;
    visited.add(name);
    if (options.exclude?.(name)) return;
    const resolvedPath = resolvePackage(name, options.searchRoots);
    if (!resolvedPath) {
      console.warn(
        `[esbuild-bundle] Could not resolve package "${name}", skipping`,
      );
      return;
    }
    copied.add(name);
    const dest = path.join(options.destNodeModules, name);
    copyPublishedTree(
      resolvedPath,
      dest,
      publishedFileFilter(resolvedPath, options.searchRoots, options.exclude),
      options.mode,
    );
    const packageJson = readPackageJson(resolvedPath);
    if (packageJson) {
      for (const dep of Object.keys(packageJson.dependencies ?? {}))
        copyPkg(dep);
      for (const dep of Object.keys(packageJson.optionalDependencies ?? {}))
        copyPkg(dep);
    }
    scanNestedDeps(resolvedPath);
  }

  function scanNestedDeps(pkgPath: string): void {
    const nested = path.join(pkgPath, "node_modules");
    if (!fs.existsSync(nested)) return;
    if (!options.searchRoots.includes(pkgPath)) {
      options.searchRoots.push(pkgPath);
    }
    for (const entry of fs.readdirSync(nested)) {
      if (entry === ".bin" || entry === ".package-lock.json") continue;
      const entryPath = path.join(nested, entry);
      if (entry.startsWith("@")) {
        for (const sub of fs.readdirSync(entryPath)) {
          readDepsAndCopy(path.join(entryPath, sub));
        }
      } else {
        readDepsAndCopy(entryPath);
      }
    }
  }

  function readDepsAndCopy(pkgPath: string): void {
    const realPath = fs.realpathSync(pkgPath);
    const packageJson = readPackageJson(realPath);
    if (packageJson) {
      for (const dep of Object.keys(packageJson.dependencies ?? {}))
        copyPkg(dep);
      for (const dep of Object.keys(packageJson.optionalDependencies ?? {}))
        copyPkg(dep);
    }
    scanNestedDeps(realPath);
  }

  for (const name of names) copyPkg(name);
  return copied;
}
