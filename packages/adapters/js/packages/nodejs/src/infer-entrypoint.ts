import { readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

const CONVENTIONAL_ENTRYPOINTS = [
  "server.js",
  "server.mjs",
  "server.cjs",
] as const;

export type ModuleSystem = "cjs" | "esm";

export type InferenceResult =
  | {
      kind: "found";
      entrypoint: string;
      moduleSystem: ModuleSystem;
    }
  | { kind: "none" }
  | { kind: "ambiguous"; candidates: string[] };

interface PackageJson {
  main?: unknown;
  type?: unknown;
}

/** A manifest Node itself would refuse to load, so the compute cannot start. */
export class PackageScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackageScopeError";
  }
}

type ManifestRead =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "found"; readonly manifest: PackageJson };

/**
 * Absent and invalid must stay distinct: treating an unreadable manifest as absent
 * makes the walk continue upward and adopt an ancestor's `type`.
 *
 * These three cases are exactly what Node rejects with `ERR_INVALID_PACKAGE_CONFIG`.
 * An unrecognized `type` STRING is not one — Node accepts `"modul"` as CommonJS.
 */
function readPackageJsonAt(manifestPath: string): ManifestRead {
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch {
    return { kind: "absent" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    return { kind: "invalid", reason: `is not valid JSON${detail}` };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid", reason: "does not contain a JSON object" };
  }

  const manifest = parsed as PackageJson;
  if (manifest.type !== undefined && typeof manifest.type !== "string") {
    return { kind: "invalid", reason: 'declares a non-string "type"' };
  }

  return { kind: "found", manifest };
}

/** Lenient by design: an unreadable root manifest means `main` is unavailable, not fatal. */
function readPackageJson(projectRoot: string): PackageJson | null {
  const read = readPackageJsonAt(join(projectRoot, "package.json"));
  return read.kind === "found" ? read.manifest : null;
}

/**
 * Node resolves a `.js` file's module system from the NEAREST `package.json`, and
 * the first one found wins even when it declares no `type` — a nested
 * `{"name":"x"}` means CommonJS under a `"type":"module"` root. Nested manifests
 * are copied into `app/` and stay authoritative there, so reading only the root
 * would bake a contradicting `__AMPLIFY_MODULE_SYSTEM__` into the launcher.
 *
 * The walk stops at `projectRoot`; nothing above it reaches the artifact, which is
 * also why `module.findPackageJSON` cannot replace this until it accepts a
 * boundary — it walks until it finds any manifest, including outside the project.
 */
function nearestPackageType(
  projectRoot: string,
  entrypoint: string,
): string | undefined {
  const root = resolve(projectRoot);
  let directory = dirname(resolve(root, entrypoint));

  for (;;) {
    const manifestPath = join(directory, "package.json");
    const read = readPackageJsonAt(manifestPath);

    if (read.kind === "invalid") {
      throw new PackageScopeError(
        `Server entrypoint "${entrypoint}" resolves its module system from ${manifestPath}, which ${read.reason}. ` +
          "That file is copied into the artifact unchanged, so Node would abort the compute at cold start with ERR_INVALID_PACKAGE_CONFIG. " +
          "Fix the package.json, or rename the entrypoint to .mjs or .cjs so its module system no longer depends on it.",
      );
    }

    if (read.kind === "found") {
      return read.manifest.type as string | undefined;
    }

    if (directory === root) {
      return undefined;
    }

    const parent = dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A thunk, not a value: `.mjs`/`.cjs` load fine past a manifest Node would reject,
 * so reading one eagerly would fail builds that would have deployed.
 */
function resolveModuleSystem(
  entrypoint: string,
  readPackageType: () => string | undefined,
): ModuleSystem {
  const extension = extname(entrypoint).toLowerCase();

  if (extension === ".mjs") {
    return "esm";
  }

  if (extension === ".cjs") {
    return "cjs";
  }

  return readPackageType() === "module" ? "esm" : "cjs";
}

/** Resolves the module system for a declared entrypoint, which never reaches inference. */
export function resolveEntrypointModuleSystem(
  projectRoot: string,
  entrypoint: string,
): ModuleSystem {
  return resolveModuleSystem(entrypoint, () =>
    nearestPackageType(projectRoot, entrypoint),
  );
}

export function inferServerEntrypoint(projectRoot: string): InferenceResult {
  const packageJson = readPackageJson(projectRoot);

  if (typeof packageJson?.main === "string") {
    const mainEntry = packageJson.main;

    if (!isFile(join(projectRoot, mainEntry))) {
      return { kind: "none" };
    }

    return {
      kind: "found",
      entrypoint: mainEntry,
      moduleSystem: resolveModuleSystem(mainEntry, () =>
        nearestPackageType(projectRoot, mainEntry),
      ),
    };
  }

  const candidates = CONVENTIONAL_ENTRYPOINTS.filter((entrypoint) =>
    isFile(join(projectRoot, entrypoint)),
  );

  if (candidates.length === 0) {
    return { kind: "none" };
  }

  if (candidates.length > 1) {
    return { kind: "ambiguous", candidates: [...candidates].sort() };
  }

  const entrypoint = candidates[0];
  return {
    kind: "found",
    entrypoint,
    moduleSystem: resolveModuleSystem(entrypoint, () =>
      nearestPackageType(projectRoot, entrypoint),
    ),
  };
}
