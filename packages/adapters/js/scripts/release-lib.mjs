/**
 * The decisions scripts/stage-publish.mjs makes, free of I/O so they can be
 * tested: publish order, "is this version on the registry", and the dist-tag.
 */
import semver from "semver";

/**
 * Workspaces in dependency order: every workspace after the ones it depends on
 * (dependencies, peerDependencies, optionalDependencies that name another
 * workspace). Throws on a cycle.
 * @param {{ name: string, manifest: object }[]} workspaces
 */
export function topologicalOrder(workspaces) {
  const names = new Set(workspaces.map((w) => w.name));
  const depsOf = (w) =>
    Object.keys({
      ...w.manifest.dependencies,
      ...w.manifest.peerDependencies,
      ...w.manifest.optionalDependencies,
    }).filter((d) => names.has(d));
  const ordered = [];
  const state = new Map();
  const visit = (w) => {
    const s = state.get(w.name);
    if (s === "done") return;
    if (s === "visiting") throw new Error(`dependency cycle at ${w.name}`);
    state.set(w.name, "visiting");
    for (const d of depsOf(w)) visit(workspaces.find((x) => x.name === d));
    state.set(w.name, "done");
    ordered.push(w);
  };
  workspaces.forEach(visit);
  return ordered;
}

/**
 * Whether `npm view <name>@<version> version --json` says the version exists.
 * Only an answer that names the version back counts. Some npm versions answer
 * a known package's unknown version with exit 0 and empty output rather than
 * E404; empty can never mean "published".
 * @param {string} version
 * @param {{ ok: boolean, out?: string }} viewResult
 */
export function publishedFromView(version, viewResult) {
  if (!viewResult.ok) return false;
  const out = (viewResult.out ?? "").trim();
  if (out === "" || out === '""' || out === "[]") return false;
  try {
    return JSON.parse(out) === version;
  } catch {
    return false;
  }
}

/**
 * The dist-tag for publishing `version`: `latest` when the package has no
 * `latest` yet or `version` is at or above it; otherwise `latest-<major>`, so
 * a back-release to an older line never moves `latest`.
 * @param {string} version
 * @param {string | undefined} liveLatest
 */
export function distTagFor(version, liveLatest) {
  if (!liveLatest || !semver.lt(version, liveLatest)) return "latest";
  return `latest-${semver.major(version)}`;
}
