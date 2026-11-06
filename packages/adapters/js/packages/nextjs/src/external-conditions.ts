import fs from "node:fs";
import path from "node:path";

const LOG_PREFIX = "[nextjs]";

/**
 * Export conditions Node resolves on its own, so the tracer and the deployed
 * runtime always agree on the branch a specifier lands in. nft traces under
 * `["node"]` plus the cjs/esm split, and takes `module-sync` too (see
 * server-trace.ts). A branch behind one of these can never be the mismatch this
 * module looks for.
 */
const RESOLVED_CONDITIONS = new Set([
  "default",
  "node",
  "import",
  "require",
  "module-sync",
]);

/** A `package.json` the trace-driven copy placed in the compute bundle. */
export interface CopiedManifest {
  /** Absolute path it was read from in the install. */
  readonly src: string;
  /** Absolute path it was written to inside the bundle. */
  readonly dest: string;
}

export interface UntracedConditionBranch {
  /** `name` from the manifest, or its directory when the field is unusable. */
  readonly packageName: string;
  /** The declared runtime condition whose branch was never traced. */
  readonly condition: string;
  /** The `exports` target that condition selects, e.g. `./dist/index.aws.js`. */
  readonly target: string;
  /** Where that target would have to be for the bundle to satisfy it. */
  readonly missingPath: string;
}

/**
 * Custom export conditions the deployed runtime will activate, as declared to
 * the build.
 *
 * A declaration is REQUIRED rather than inferred, because no property of a
 * condition marks it as one Node will select. Warning on every condition the
 * trace did not resolve was measured against a real install of this repo: 290
 * packages declare an object `exports`, between them naming 11 conditions
 * outside Node's own set, and effectively all are inert bundler or foreign-
 * runtime keys whose target is legitimately absent from a Lambda bundle —
 * `@aws-sdk/core` declares `"module": "./dist-es/index.js"`, `rxjs` declares
 * `"es2015"`. Reporting those would fire on ordinary apps, so the signal has to
 * come from the deployment rather than from the package.
 *
 * Read from `AMPLIFY_RUNTIME_CONDITIONS` (comma-separated) and from a
 * `--conditions` / `-C` flag in `NODE_OPTIONS`, which is where a runtime that
 * needs a condition already carries it. Conditions Node resolves anyway are
 * dropped: naming them changes nothing about what gets traced.
 */
export function readRuntimeConditions(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const declared = new Set<string>();

  for (const value of (env.AMPLIFY_RUNTIME_CONDITIONS ?? "").split(",")) {
    const condition = value.trim();
    if (condition !== "") declared.add(condition);
  }

  const nodeOptions = env.NODE_OPTIONS ?? "";
  // Anchored on a boundary so a flag that merely ENDS in `-C` cannot match.
  const flagPattern = /(?:^|\s)(?:--conditions|-C)(?:=|\s+)([^\s"']+)/g;
  for (const match of nodeOptions.matchAll(flagPattern)) {
    const condition = match[1].trim();
    if (condition !== "") declared.add(condition);
  }

  return [...declared].filter((c) => !RESOLVED_CONDITIONS.has(c)).sort();
}

/**
 * Collects every `exports` target reachable only through one of `declared`,
 * keyed by that condition.
 *
 * A leaf is reachable at runtime only when every condition gating it is either
 * declared or one Node resolves itself, so any other key prunes its subtree —
 * that is what keeps a branch nested under `browser` or `module` out of the
 * result. `activeCondition` is the outermost declared condition on the path:
 * once set it dominates, since the leaf below it is reachable only when that
 * condition is active, whatever standard conditions sit between.
 */
function collectConditionTargets(
  node: unknown,
  activeCondition: string | null,
  declared: ReadonlySet<string>,
  out: Map<string, Set<string>>,
): void {
  if (typeof node === "string") {
    if (activeCondition === null) return;
    let targets = out.get(activeCondition);
    if (targets === undefined) {
      targets = new Set();
      out.set(activeCondition, targets);
    }
    targets.add(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectConditionTargets(item, activeCondition, declared, out);
    }
    return;
  }
  if (typeof node !== "object" || node === null) return;

  for (const [key, value] of Object.entries(node)) {
    // A key starting with "." is a subpath, not a condition.
    if (key.startsWith(".")) {
      collectConditionTargets(value, activeCondition, declared, out);
      continue;
    }
    if (declared.has(key)) {
      collectConditionTargets(value, activeCondition ?? key, declared, out);
      continue;
    }
    if (RESOLVED_CONDITIONS.has(key)) {
      collectConditionTargets(value, activeCondition, declared, out);
      continue;
    }
    // Neither the runtime nor the tracer selects this key: prune.
  }
}

/**
 * Finds packages whose branch for a declared runtime condition is absent from
 * the bundle.
 *
 * Next traces every dependency under the default conditions — `collect-build-
 * traces` passes no `conditions` to nft, and neither does Vercel's own Next
 * builder — so a package resolved at runtime under `--conditions=<name>` ships
 * the wrong `exports` branch: the traced file is present, the one the runtime
 * asks for is not, and nft reports no warning about it. The build stays green
 * and the server dies at require time with MODULE_NOT_FOUND.
 *
 * Existence, not declaration, is the trigger. A package whose branch is already
 * in the bundle — because the app added it through `outputFileTracingIncludes` —
 * is not reported, so the finding disappears once the workaround is in place
 * instead of nagging forever.
 *
 * Wildcard targets (`./*`) name a set this cannot enumerate, so they are skipped
 * rather than guessed at: a condition expressed only as a wildcard subpath goes
 * unreported.
 */
export function findUntracedConditionBranches(
  manifests: readonly CopiedManifest[],
  runtimeConditions: readonly string[],
): UntracedConditionBranch[] {
  if (runtimeConditions.length === 0) return [];
  const declared = new Set(runtimeConditions);
  const findings: UntracedConditionBranch[] = [];
  const seen = new Set<string>();

  for (const { src, dest } of manifests) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(src, "utf-8"));
    } catch {
      // A manifest that will not parse is not this check's business: the copy
      // already succeeded and the runtime's own resolver reports it far better.
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const manifest = parsed as { name?: unknown; exports?: unknown };
    const exportsField = manifest.exports;
    // A string `exports` carries no conditions at all.
    if (typeof exportsField !== "object" || exportsField === null) continue;

    const byCondition = new Map<string, Set<string>>();
    collectConditionTargets(exportsField, null, declared, byCondition);
    if (byCondition.size === 0) continue;

    const packageName =
      typeof manifest.name === "string" && manifest.name !== ""
        ? manifest.name
        : path.basename(path.dirname(src));
    const packageDir = path.dirname(dest);

    for (const [condition, targets] of byCondition) {
      for (const target of targets) {
        if (target.includes("*")) continue;
        const missingPath = path.resolve(packageDir, target);
        if (fs.existsSync(missingPath)) continue;
        const key = `${packageName} ${condition} ${target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ packageName, condition, target, missingPath });
      }
    }
  }

  return findings.sort(
    (a, b) =>
      a.packageName.localeCompare(b.packageName) ||
      a.condition.localeCompare(b.condition) ||
      a.target.localeCompare(b.target),
  );
}

/**
 * Reports findings as a WARNING, never a failure.
 *
 * A declared condition is not proof that this compute loads the affected
 * subpath: the condition may be meant for another process, or the branch may
 * belong to an export the app never imports. Failing would then reject an app
 * that builds and deploys fine on `next build` standalone and on Vercel, which
 * trace exactly the same way. The value added over upstream is the diagnostic:
 * nft resolves the wrong branch silently, so without this the first signal is a
 * 503.
 */
export function reportUntracedConditionBranches(
  findings: readonly UntracedConditionBranch[],
): void {
  if (findings.length === 0) return;

  const conditions = [...new Set(findings.map((f) => f.condition))].join(", ");
  console.warn(
    `${LOG_PREFIX} the runtime declares export condition(s) ${conditions}, but ` +
      `${findings.length} branch(es) selected by them are absent from the ` +
      `compute bundle:`,
  );
  for (const finding of findings) {
    console.warn(
      `${LOG_PREFIX}   ${finding.packageName}: condition "${finding.condition}" ` +
        `-> ${finding.target}`,
    );
  }
  console.warn(
    `${LOG_PREFIX} Next traces dependencies under the default export ` +
      `conditions, so each of those resolves at runtime to a file that was ` +
      `never packaged and fails with MODULE_NOT_FOUND. Add the branch and its ` +
      `transitive dependencies via outputFileTracingIncludes in next.config, or ` +
      `stop activating the condition in the deployed runtime.`,
  );
}
