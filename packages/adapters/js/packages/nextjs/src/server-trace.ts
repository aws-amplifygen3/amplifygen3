import path from "node:path";
import { createRequire } from "node:module";
import { nodeFileTrace } from "@vercel/nft";
import type { NodeFileTraceOptions } from "@vercel/nft";
import {
  classifyTraceWarnings,
  formatTraceWarningReport,
} from "./trace-warnings.js";
import type { BuildContext } from "./types.js";

const LOG_PREFIX = "[nextjs]";

/**
 * Set to print the warnings classified as expected instead of only counting
 * them. Read here rather than threaded through `BuildContext` because the
 * adapter is invoked by `next build`, which passes no adapter-specific options.
 */
export const TRACE_WARNINGS_ENV = "AMPLIFY_TRACE_WARNINGS";

/**
 * The exact module set Next traces for `output: "standalone"`, read from
 * next@16.3.0 `dist/build/collect-build-traces.js` (`serverEntries`). Keep this
 * list in lockstep with that array: a missing root silently shrinks the closure
 * and the omission only surfaces as a runtime `Cannot find module` in Lambda.
 */
export const SERVER_TRACE_ROOT_SPECIFIERS = [
  "next/dist/server/lib/start-server",
  "next/dist/server/next",
  "next/dist/server/require-hook",
  "next/dist/server/next-server",
] as const;

/**
 * Minimal port of Next's `serverIgnores`. Each glob is load-bearing against a
 * real next@16.3.0 install: dropping the list adds 24 `*.dev.js`, 37 `*.map`,
 * 5 `compiled/webpack/*` and 3 `next/dist/pages/*` files to the closure.
 */
const SERVER_TRACE_IGNORES = [
  "**/next/dist/compiled/next-server/**/*.dev.js",
  "**/next/dist/compiled/webpack/*",
  "**/node_modules/webpack5/**/*",
  "**/*.d.ts",
  "**/*.map",
  "**/next/dist/pages/**/*",
] as const;

/**
 * `moduleSyncCatchall` exists only on Next's vendored nft fork, not on the
 * public `@vercel/nft` typings. Public 0.30.4 already honours the `module-sync`
 * export condition unconditionally on Node >= 22, so passing the flag is inert
 * there and forward-compatible if nft upstreams it. Widen the option type
 * rather than casting the whole literal, so every other option stays checked.
 */
type ServerTraceOptions = NodeFileTraceOptions & {
  moduleSyncCatchall?: boolean;
};

export interface NextServerTrace {
  version: 1;
  files: string[];
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function isOutside(from: string, target: string): boolean {
  const rel = path.relative(from, target);
  return (
    rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  );
}

function resolveTraceRoots(projectDir: string): string[] {
  const appRequire = createRequire(path.join(projectDir, "package.json"));
  return SERVER_TRACE_ROOT_SPECIFIERS.map((specifier) => {
    try {
      return appRequire.resolve(specifier);
    } catch {
      throw new Error(
        `${LOG_PREFIX} cannot resolve "${specifier}" from the application at ` +
          `"${projectDir}". The "next" package must be installed and resolvable ` +
          `from "${path.join(projectDir, "package.json")}" (searched that ` +
          `directory and every parent "node_modules"). Install "next" in the ` +
          `application before computing the server trace.`,
      );
    }
  });
}

/**
 * nft resolves relative ignore globs and, more importantly, every emitted path
 * against `base`. Its default ignore drops anything starting with `../`, so a
 * `base` that does not contain the resolved roots discards almost the entire
 * closure WITHOUT throwing: against this monorepo, `base: projectDir` yields 4
 * files where `base: repoRoot` yields 1986. That partial trace passes every
 * "file exists" check downstream and only fails at runtime, so reject it here.
 */
function assertRootsInsideBase(
  base: string,
  roots: readonly string[],
  projectDir: string,
): void {
  const outside = roots.filter((root) => isOutside(base, root));
  if (outside.length === 0) return;
  throw new Error(
    `${LOG_PREFIX} repoRoot "${base}" does not contain the "next" install ` +
      `used by the application at "${projectDir}". Tracing with this root would ` +
      `silently drop most of the server closure instead of failing, because ` +
      `@vercel/nft ignores every path outside its base. Roots outside repoRoot:` +
      `\n  ${outside.join("\n  ")}\n` +
      `Set repoRoot to a directory that contains both the application and its ` +
      `hoisted node_modules (Next uses outputFileTracingRoot for this).`,
  );
}

function buildIgnoreList(repoRoot: string, distDir: string): string[] {
  const ignores: string[] = [...SERVER_TRACE_IGNORES];
  // Build output is produced by the bundler and traced by its own per-route
  // *.nft.json files. This trace covers only the `next` package's CJS server
  // files, so keep the whole dist subtree out of it.
  if (!isOutside(repoRoot, distDir)) {
    ignores.push(`${toPosix(path.relative(repoRoot, distDir))}/**`);
  }
  return ignores;
}

/**
 * Reports nft's warnings classified into noise and signal rather than verbatim.
 *
 * A clean Next app always produces dozens of unresolvable optional requires, so
 * the raw list buried the rare real warning and trained customers to ignore the
 * build log. See trace-warnings.ts for what counts as expected and
 * why suppressing it is safe.
 */
function reportWarnings(warnings: Set<Error>): void {
  if (warnings.size === 0) return;

  const report = classifyTraceWarnings(
    [...warnings].map((warning) => warning.message),
  );
  const lines = formatTraceWarningReport(report, {
    verbose: Boolean(process.env[TRACE_WARNINGS_ENV]),
    verboseEnvVar: TRACE_WARNINGS_ENV,
  });

  // Only genuinely-unexpected warnings go to the warning channel; an
  // all-expected trace is normal build progress, not something to flag.
  const emit = report.actionable.length > 0 ? console.warn : console.log;
  for (const line of lines) {
    emit(`${LOG_PREFIX} ${line}`);
  }
}

/**
 * Traces the closure of the `next` package's own CJS server entrypoints, the
 * set `require('next')` and `require('next/dist/server/lib/start-server')` need
 * at runtime. Turbopack emits per-route `*.nft.json` but no top-level
 * `next-server.js.nft.json`, so this recomputes that one.
 *
 * Returned paths are relative to `ctx.distDir`, matching what the trace reader
 * assumes (`path.resolve(path.dirname(nftFile), entry)`) and what Next's own
 * `copyTracedFiles` expects. nft emits paths relative to `base` (repoRoot), so
 * each entry is rebased from repoRoot-relative to distDir-relative here.
 */
export async function computeNextServerTrace(
  ctx: BuildContext,
): Promise<NextServerTrace> {
  const { projectDir, repoRoot, distDir } = ctx;
  const roots = resolveTraceRoots(projectDir);
  assertRootsInsideBase(repoRoot, roots, projectDir);

  const options: ServerTraceOptions = {
    base: repoRoot,
    processCwd: projectDir,
    mixedModules: true,
    moduleSyncCatchall: true,
    ignore: buildIgnoreList(repoRoot, distDir),
  };
  const result = await nodeFileTrace(roots, options);
  reportWarnings(result.warnings);

  const traced = new Set([...result.fileList, ...result.esmFileList]);
  const files = [...traced]
    .map((entry) =>
      toPosix(path.relative(distDir, path.resolve(repoRoot, entry))),
    )
    .sort();

  return { version: 1, files };
}
