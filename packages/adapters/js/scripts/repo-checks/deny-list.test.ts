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
 *   the generic rules alone.
 */
interface DenyRule {
  name: string;
  pattern: RegExp;
}

const PUBLIC_DENY: DenyRule[] = [
  // The `@amzn` org on npmjs.com is reserved and kept empty, so a dependency on
  // it can only resolve against an internal registry. Nothing in this repo may
  // use it: packages that are never published carry the public scope too and
  // are kept off the registry by `"private": true` (checked below).
  { name: "internal npm scope", pattern: /@amzn\// },
  // Matches a hostname or an email address on one of the internal domains.
  // The optional `local@` keeps an employee address from matching as the bare
  // public `amazon.com` host.
  {
    name: "internal hostname",
    pattern:
      /(?:\b[a-z0-9._%+-]+@)?\b(?:[a-z0-9.-]+\.)?(amazon\.com|amazon\.dev|a2z\.com|aws\.dev)\b/i,
  },
  // Build-system names and the directory layout its workspaces and build
  // outputs use.
  {
    name: "internal build tooling",
    pattern:
      /\bbrazil[-_a-z]*\b|npm-pretty-much|\bNpmPrettyMuch\b|\bAL2_x86_64\b|DEV\.STD\.PTHREAD|\/workplace\//i,
  },
  {
    name: "internal review or ticket ids",
    pattern: /\bCR-\d{6,}\b|\b[PVD]\d{8,}\b|\bSIM-?\d+\b/,
  },
  {
    name: "API Gateway endpoint",
    pattern: /[a-z0-9]{10}\.execute-api\.[a-z0-9-]+\.amazonaws\.com/,
  },
  { name: "AWS account id", pattern: /\b\d{12}\b/ },
];

/**
 * Public hostnames and the standard open-source mailboxes the hostname rule
 * must not flag. Any other `user@amazon.com` address is an internal reference.
 */
const PUBLIC_HOSTNAMES = [
  /^(www\.)?amazon\.com$/i,
  /^aws\.amazon\.com$/i,
  /^docs\.aws\.amazon\.com$/i,
  /^opensource-codeofconduct@amazon\.com$/i,
  /^aws-security@amazon\.com$/i,
  /^github\.com$/i,
];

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
  // Consumed only by the internal build system; excluded from the export.
  /^Config$/,
  // The export's own manifest names the internal keys it strips.
  /^oss-export\.json$/,
  // The public monorepo's root package.json: not a workspace package here, and
  // scanned in place (as `../../../package.json`) when the export is checked.
  /^oss\/package\.json$/,
  // Third-party license text.
  /^LICENSE$/,
  // Lockfile: registry URLs are rewritten before export.
  /^package-lock\.json$/,
];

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
  // The pack script detects the internal release build by one documented
  // environment-variable name, which is an identifier, not a codename. Exempt
  // that token alone, in those two files alone: the rule is re-applied to the
  // line with the token removed, so any other match the rule knows — a
  // codename, a build-system name, a platform string, a workspace path — on
  // the same line is still caught.
  if (
    rule.name === "internal build tooling" &&
    (file === "scripts/pack-registry-tarballs.mjs" ||
      file === "scripts/repo-checks/pack-registry-tarballs.test.ts") &&
    /BRAZIL_PACKAGE_NAME/.test(line)
  ) {
    return !matches(rule, line.replace(/BRAZIL_PACKAGE_NAME/g, ""));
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
function matches(rule: DenyRule, line: string): boolean {
  if (rule.name !== "internal hostname") {
    // A rule loaded with a `g` or `y` flag is stateful: `.test()` advances
    // `lastIndex` and the same object is reused for every line. Reset first.
    rule.pattern.lastIndex = 0;
    return rule.pattern.test(line);
  }
  const flags = rule.pattern.flags.includes("g")
    ? rule.pattern.flags
    : rule.pattern.flags + "g";
  const re = new RegExp(rule.pattern.source, flags);
  for (const m of line.matchAll(re)) {
    if (!PUBLIC_HOSTNAMES.some((pub) => pub.test(m[0]))) return true;
  }
  return false;
}

const SELF = "scripts/repo-checks/deny-list.test.ts";

/**
 * This file spells out the generic patterns it enforces, so it is exempt from
 * those. It is deliberately NOT exempt from the local rules: nothing in it may
 * name one of those terms, which is why they live outside the repository.
 */
function isSelfExempt(file: string, rule: DenyRule): boolean {
  return file === SELF && PUBLIC_DENY.includes(rule);
}

/** Files under `dir` whose path matches `pattern`. */
function walk(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const abs = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return walk(abs, pattern);
    return pattern.test(abs) ? [abs] : [];
  });
}

function trackedFiles(): string[] {
  return [...new Set(listRepositoryFiles())]
    .filter((f) => existsSync(f))
    .filter((f) => TEXT_EXTENSIONS.test(f) || f === "LICENSE" || f === "Config")
    .filter((f) => !ALLOW.some((re) => re.test(f)));
}

describe("deny list", () => {
  const files = trackedFiles();
  const rules = [...PUBLIC_DENY, ...loadLocalRules()];

  it("scans a non-trivial number of files", () => {
    expect(files.length).toBeGreaterThan(100);
  });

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
