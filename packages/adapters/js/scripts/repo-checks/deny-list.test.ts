import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Fails the build if any tracked text file contains a reference to internal
 * infrastructure, tooling, or naming that must not appear in this repository.
 *
 * Rules come from two places:
 *
 * - The generic rules below, which describe shapes of internal references
 *   (private npm scope, internal hostnames, ticket ids, account ids) and are
 *   safe to publish with the repository.
 * - `.deny-local.json` at the repository root, when present: extra rules for
 *   terms that must not be named in the repository itself. It is gitignored,
 *   so it exists only in a maintainer's workspace; a checkout without it runs
 *   the generic rules alone. The export script requires it.
 */
import { PUBLIC_DENY, matches } from "./deny-rules.mjs";

interface DenyRule {
  name: string;
  pattern: RegExp;
}

// Resolved against the repository root at load time: the staged-export scan
// below changes the working directory, and the local rules must still apply
// to it (the staging directory never contains this file).
const LOCAL_RULES_FILE = resolve(process.cwd(), ".deny-local.json");

interface LocalRule {
  name: string;
  pattern: string;
  flags?: string;
}

/** Extra rules from the maintainer's local file, or none when it is absent. */
function loadLocalRules(): DenyRule[] {
  if (!existsSync(LOCAL_RULES_FILE)) {
    console.log(
      `[deny-list] .deny-local.json not present; running the generic rules only.`,
    );
    return [];
  }
  const parsed = JSON.parse(readFileSync(LOCAL_RULES_FILE, "utf8")) as {
    rules?: LocalRule[];
  };
  return (parsed.rules ?? []).map((r) => ({
    name: r.name,
    pattern: new RegExp(r.pattern, r.flags ?? ""),
  }));
}

const TEXT_EXTENSIONS =
  /\.(ts|cts|mts|js|cjs|mjs|json|jsonc|md|yml|yaml|toml|rs|astro|svelte|vue|css|html|txt)$/;

const ALLOW = [
  // The public monorepo's root package.json: not a workspace package here, and
  // scanned in place (as `../../../package.json`) when the export is checked.
  /^oss\/package\.json$/,
  // Third-party license text.
  /^LICENSE$/,
  // Lockfile: registry URLs are rewritten before export.
  /^package-lock\.json$/,
];

/**
 * Files the export drops (`exclude` in oss-export.json, file entries only; a
 * trailing slash marks a directory, which stays scanned). They exist for the
 * internal build or this checkout's maintainers and may name what the public
 * tree may not, so they are exempt when the repository is scanned. The
 * exemption is read from the export manifest rather than listed here, so it
 * cannot outlive the exclusion: a file taken off `exclude` is scanned on the
 * next run. When the staged export is scanned nothing is exempt on this
 * basis, and a test below asserts these files are absent from it.
 */
const EXPORT_MANIFEST = resolve(process.cwd(), "oss-export.json");
/**
 * Empty where the manifest is absent: the public repository, which is itself
 * the export and so holds none of the excluded files. Resolved at load time,
 * before the staged-export scan changes directory.
 */
const EXCLUDED_FROM_EXPORT: string[] = existsSync(EXPORT_MANIFEST)
  ? (
      JSON.parse(readFileSync(EXPORT_MANIFEST, "utf8")) as {
        exclude?: string[];
      }
    ).exclude!.filter((entry) => !entry.endsWith("/"))
  : [];

// The root package.json carries one build-system key for the internal build.
/**
 * Exemptions are per rule: a line that names a private workspace package is
 * exempt from the scope rule only, so an internal hostname or account id on
 * the same line is still caught.
 */
function isAllowedLine(file: string, line: string, rule: DenyRule): boolean {
  if (
    rule.name === "internal build tooling" &&
    file === "package.json" &&
    line.trim().startsWith('"npm-pretty-much"')
  ) {
    return true;
  }
  return false;
}

/**
 * Directory names never scanned when walking the tree without git: the
 * generated and dependency output `.gitignore` lists, plus `.git` itself.
 * Kept in sync with .gitignore by hand; the git path is authoritative.
 */
/** Files .gitignore excludes that may still be present in a plain export. */
const IGNORED_FILES = (name: string): boolean =>
  name === LOCAL_RULES_FILE || name === ".DS_Store" || name.endsWith(".log");

// `build` is ignored at the repository root only (.gitignore's `/build`):
// packages/nodejs/src/build is source.
const IGNORED_ROOT_DIRS = new Set(["build"]);
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  ".amplify",
  ".next",
  ".open-next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".astro",
]);

/**
 * Every file in the repository, as `git ls-files` sees it (tracked plus
 * untracked-not-ignored). The internal build system exports the package as a
 * plain directory with no `.git` and sometimes no `git` binary, so when git
 * is unusable the tree is walked directly with the same ignore set.
 */
function listRepositoryFiles(): string[] {
  // scripts/oss-export.mjs sets DENY_LIST_ROOT to the staged open-source tree
  // and DENY_LIST_WORKSPACE to this workspace's location inside it. The scan
  // runs from the staged workspace so every path-keyed exemption below sees
  // the same workspace-relative paths as in the repository; the repository
  // root files staged above the workspace are listed as `../..` paths and
  // get the content rules only (the workspace-shape tests skip them).
  const stagedRoot = process.env.DENY_LIST_ROOT;
  if (stagedRoot) {
    const workspace = join(stagedRoot, process.env.DENY_LIST_WORKSPACE ?? "");
    process.chdir(workspace);
    const out: string[] = [];
    const walkStaged = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (dir === workspace && IGNORED_ROOT_DIRS.has(entry.name)) continue;
        const abs = join(dir, entry.name);
        if (abs === workspace) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walkStaged(abs, rel);
        else if (!IGNORED_FILES(entry.name)) out.push(rel);
      }
    };
    walkStaged(workspace, "");
    walkStaged(stagedRoot, relative(workspace, stagedRoot));
    return out;
  }
  try {
    return execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
      .split("\0")
      .filter(Boolean);
  } catch {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (dir === "." && IGNORED_ROOT_DIRS.has(entry.name)) continue;
        const rel = dir === "." ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (!IGNORED_FILES(entry.name)) out.push(rel);
      }
    };
    walk(".");
    return out;
  }
}

/** Hits for `rule` in `line`, ignoring hostnames that are public. */
const SELF = new Set([
  "scripts/repo-checks/deny-list.test.ts",
  "scripts/repo-checks/deny-rules.mjs",
]);

/**
 * The rules module spells out the generic patterns, and this file quotes them
 * in its own tests, so both are exempt from those. They are deliberately NOT
 * exempt from the local rules: nothing in them may name one of those terms,
 * which is why they live outside the repository.
 */
function isSelfExempt(file: string, rule: DenyRule): boolean {
  return SELF.has(file) && PUBLIC_DENY.includes(rule);
}

/** Files under `dir` whose path matches `pattern`. */
function walk(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const abs = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return walk(abs, pattern);
    return pattern.test(abs) ? [abs] : [];
  });
}

const scanningStagedExport = Boolean(process.env.DENY_LIST_ROOT);

function trackedFiles(): string[] {
  return [...new Set(listRepositoryFiles())]
    .filter((f) => existsSync(f))
    .filter((f) => TEXT_EXTENSIONS.test(f) || f === "LICENSE" || f === "Config")
    .filter((f) => !ALLOW.some((re) => re.test(f)))
    .filter((f) => scanningStagedExport || !EXCLUDED_FROM_EXPORT.includes(f));
}

describe("deny list", () => {
  const files = trackedFiles();
  const rules = [...PUBLIC_DENY, ...loadLocalRules()];

  it("scans a non-trivial number of files", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it.skipIf(scanningStagedExport || !existsSync(EXPORT_MANIFEST))(
    "names only existing files as excluded from the export",
    () => {
      // Guards the exemption above against a stale manifest entry.
      for (const f of EXCLUDED_FROM_EXPORT) {
        expect(existsSync(f), f).toBe(true);
      }
    },
  );

  it.skipIf(!scanningStagedExport)(
    "contains none of the files the export excludes",
    () => {
      // The repository scan exempts these for being excluded; the staged
      // tree must therefore not contain them, or they shipped unscanned.
      for (const f of EXCLUDED_FROM_EXPORT) {
        expect(existsSync(f), `${f} was staged despite being excluded`).toBe(
          false,
        );
      }
    },
  );

  it("tracks no symbolic links", () => {
    // A symlink's target is a path string the content scan never reads (it
    // has no text extension, and reading it follows the link), yet it ships
    // verbatim in the repository. The build system creates `build` as a
    // symlink into its own workspace layout; it must stay untracked. Checked
    // on the filesystem so it also runs where git is unavailable.
    const symlinks = listRepositoryFiles().filter((f) => {
      try {
        return lstatSync(f).isSymbolicLink();
      } catch {
        return false;
      }
    });
    expect(symlinks, symlinks.join("\n")).toEqual([]);
  });

  it("marks every package that is not a published workspace as private", () => {
    // Every package.json in the tree carries the public scope. What keeps a
    // test fixture, the repo root or a build-time helper off the registry is
    // `"private": true`, so a missing flag is the only thing a publish would
    // not refuse. The published set is the direct workspaces under packages/
    // (packages/internal/* and fixtures are not workspaces that publish).
    const offenders: string[] = [];
    for (const file of files.filter(
      (f) => /(^|\/)package\.json$/.test(f) && !f.startsWith("../"),
    )) {
      const pkg = JSON.parse(readFileSync(file, "utf8")) as {
        name?: string;
        private?: boolean;
      };
      if (!pkg.name) continue;
      if (!pkg.name.startsWith("@aws-amplifygen3/")) {
        offenders.push(
          `${file}: "${pkg.name}" is outside the @aws-amplifygen3/ scope`,
        );
        continue;
      }
      const isPublished =
        /^packages\/[^/]+\/package\.json$/.test(file) && pkg.private !== true;
      if (!isPublished && pkg.private !== true) {
        offenders.push(
          `${file}: non-published package "${pkg.name}" is not private`,
        );
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("copies no private package manifest into a published dist/", () => {
    // A build step that copies a private workspace package into a published
    // package's dist/ (deployment-manifest's WASM binding, the adapters'
    // vendored node_modules) would ship a package that was never meant to
    // leave the repo. Scan every manifest under dist/ of every published
    // package that has been built.
    const privateNames = new Set<string>();
    for (const f of files.filter((f) => /(^|\/)package\.json$/.test(f))) {
      const pkg = JSON.parse(readFileSync(f, "utf8")) as {
        name?: string;
        private?: boolean;
      };
      if (pkg.name && pkg.private === true) privateNames.add(pkg.name);
    }
    const offenders: string[] = [];
    const published = files
      .filter((f) => /^packages\/[^/]+\/package\.json$/.test(f))
      .filter((f) => {
        const pkg = JSON.parse(readFileSync(f, "utf8")) as {
          private?: boolean;
        };
        return pkg.private !== true;
      })
      .map((f) => f.replace(/\/package\.json$/, "/dist"));
    for (const dist of published) {
      if (!existsSync(dist)) continue;
      for (const manifest of walk(dist, /(^|\/)package\.json$/)) {
        const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
          name?: string;
        };
        if (pkg.name && privateNames.has(pkg.name))
          offenders.push(`${manifest}: ${pkg.name}`);
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  for (const rule of rules) {
    it(`contains no ${rule.name}`, () => {
      const hits: string[] = [];
      for (const file of files) {
        if (isSelfExempt(file, rule)) continue;
        const lines = readFileSync(file, "utf8").split("\n");
        lines.forEach((line, i) => {
          if (isAllowedLine(file, line, rule)) return;
          if (matches(rule, line))
            hits.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
      }
      expect(hits, hits.join("\n")).toEqual([]);
    });
  }
});
