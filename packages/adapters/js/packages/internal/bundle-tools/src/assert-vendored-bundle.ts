import fs from "fs";
import path from "path";
import {
  ALWAYS_SKIPPED_ENTRIES,
  DEVELOPMENT_ENTRIES,
  SKIPPED_FILE_PATTERNS,
  isPlatformBinaryPackage,
  readPackageJson,
} from "./dependency-resolver.js";

/**
 * Checks a vendored `node_modules` written by an adapter's bundle script, using
 * the same constants `publishedFileFilter` applies, so the test cannot drift
 * from the filter. Returns a list of problems; an empty list means the bundle
 * is as the filter promises.
 *
 * - every package in `expected` is present with a package.json
 * - every workspace (`@aws-amplifygen3/`) package carries dist/ and LICENSE
 *   but no src/ or test/
 * - no file is under an always-skipped entry, matches a skipped file pattern,
 *   or sits in a development directory of a package that declares no `files`
 * - no package with a platform-specific binary (esbuild, @esbuild/*,
 *   @ast-grep/*) is vendored at any depth; the consumer's install provides it
 */
export function assertVendoredBundle(
  bundleNodeModules: string,
  expected: readonly string[],
): string[] {
  const problems: string[] = [];
  if (!fs.existsSync(bundleNodeModules)) {
    return [`${bundleNodeModules} is missing; run \`npm run build\` first`];
  }
  for (const name of expected) {
    if (!fs.existsSync(path.join(bundleNodeModules, name, "package.json"))) {
      problems.push(`expected package not vendored: ${name}`);
    }
  }
  for (const name of expected.filter((n) =>
    n.startsWith("@aws-amplifygen3/"),
  )) {
    const root = path.join(bundleNodeModules, name);
    if (!fs.existsSync(root)) continue;
    const entries = new Set(fs.readdirSync(root));
    for (const must of ["dist", "LICENSE"]) {
      if (!entries.has(must)) problems.push(`${name}: missing ${must}`);
    }
    for (const never of ["src", "test"]) {
      if (entries.has(never)) problems.push(`${name}: ships ${never}/`);
    }
  }
  for (const rel of walk(bundleNodeModules)) {
    const segments = rel.split("/");
    const base = segments[segments.length - 1];
    if (isPlatformBinaryPackage(packageNameOf(segments))) {
      problems.push(`platform-binary package vendored: ${rel}`);
      continue;
    }
    if (segments.some((s) => ALWAYS_SKIPPED_ENTRIES.has(s))) {
      problems.push(`always-skipped entry shipped: ${rel}`);
    } else if (SKIPPED_FILE_PATTERNS.some((re) => re.test(base))) {
      problems.push(`skipped file pattern shipped: ${rel}`);
    } else {
      const owner = owningPackage(segments);
      const inner = segments.slice(owner.length);
      if (
        inner.some((s) => DEVELOPMENT_ENTRIES.has(s)) &&
        !readPackageJson(path.join(bundleNodeModules, ...owner))?.files
      ) {
        problems.push(`development directory shipped: ${rel}`);
      }
    }
  }
  return problems;
}

/** Name (`foo` or `@scope/foo`) of the innermost package owning a path. */
function packageNameOf(segments: string[]): string {
  const owner = owningPackage(segments);
  const scoped = owner[owner.length - 2]?.startsWith("@") ?? false;
  return owner.slice(scoped ? -2 : -1).join("/");
}

/** Path segments up to and including the root of the package owning a path. */
function owningPackage(segments: string[]): string[] {
  const idx = segments.lastIndexOf("node_modules");
  const start = idx + 1;
  const nameLen = segments[start]?.startsWith("@") ? 2 : 1;
  return segments.slice(0, start + nameLen);
}

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(abs);
      else out.push(path.relative(root, abs).split(path.sep).join("/"));
    }
  };
  visit(root);
  return out;
}
