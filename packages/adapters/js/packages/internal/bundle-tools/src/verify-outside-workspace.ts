import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  copyPackageWithDeps,
  copyPublishedTree,
  publishedFileFilter,
  readPackageJson,
  resolvePackage,
} from "./dependency-resolver.js";

/** One module to load from the copy, with the shape its exports must have. */
export interface VerifyEntry {
  /** Module path relative to `artifactDir`. */
  entry: string;
  /** Named exports that must be functions once the entry loads. */
  expectFunctions?: readonly string[];
  /** Named exports that must be strings once the entry loads. */
  expectStrings?: readonly string[];
  /**
   * Shape of the default export: `"function"`, or the names of methods an
   * exported object must have (the Next.js adapter contract is an object).
   */
  expectDefault?: "function" | { methods: readonly string[] };
}

export interface VerifyOutsideWorkspaceOptions extends VerifyEntry {
  /** The package whose artifact is verified (holds `package.json`). */
  packageDir: string;
  /**
   * Directory copied out of the workspace, relative to `packageDir`. The
   * published artifact: `dist` for a library-shaped adapter, `dist/bundle` for
   * a bundle-shaped one.
   */
  artifactDir: string;
  /** Where declared dependencies are resolved from (workspace install). */
  searchRoots: string[];
  /**
   * Further modules to load from the same copy, after `entry`. For an artifact
   * with more than one entry point, where a second one reaches dependencies
   * the first does not.
   */
  entries?: readonly VerifyEntry[];
  /**
   * Further checks against the copy, run after every entry loads. Receives
   * the absolute path of the copied artifact, still beside the consumer-shaped
   * `node_modules`. For checks that are not import checks.
   */
  also?: (artifactCopy: string) => void;
}

/**
 * Loads a published artifact from a copy OUTSIDE the workspace, beside a
 * `node_modules` holding the package's declared dependencies, each with its
 * own dependencies nested beneath it — the layout `npm install
 * --install-strategy=nested` produces, and the strictest a consumer can have.
 *
 * Importing the artifact in place proves nothing: Node walks up from `dist/`
 * and silently resolves bare specifiers through the workspace's
 * `node_modules`, so an import of something neither vendored nor declared is
 * found anyway, and `esbuild` may resolve to whichever copy a sibling package
 * planted (vite installs its own under `packages/sveltekit/node_modules`).
 * From the copy, every bare import must resolve from the artifact itself or
 * from a declared dependency, and `esbuild` must reach the consumer's copy at
 * the declared version.
 *
 * Only the host's `@esbuild/<platform>` is provided, as npm's optional
 * dependency install would; the other platform packages are absent here just
 * as they are on a consumer's machine.
 *
 * Provided packages are hardlinked file by file, never symlinked: a symlink
 * resolves to its workspace realpath, and `esbuild` would then locate its
 * platform package through the workspace — the leak this directory exists to
 * rule out. A hardlink has no separate realpath, and copies nothing.
 *
 * @throws when a declared dependency is not installed, or the entry fails to
 *         load, lacks an expected export, or resolves `esbuild` outside the
 *         consumer layout.
 */
export function verifyOutsideWorkspace(
  options: VerifyOutsideWorkspaceOptions,
): void {
  const manifest = readPackageJson(options.packageDir);
  if (manifest === null || manifest.name === undefined) {
    throw new Error(`Could not read package.json at ${options.packageDir}`);
  }
  const declared = Object.keys(manifest.dependencies ?? {});
  for (const name of declared) {
    if (resolvePackage(name, options.searchRoots) === null) {
      throw new Error(
        `Declared dependency "${name}" is not installed; it must be provided to verify ${manifest.name} outside the workspace.`,
      );
    }
  }

  // Realpath: Node realpaths every module it resolves, so the probe's "inside
  // the layout" comparison must start from a realpath too. On macOS os.tmpdir()
  // is under /var, a symlink to /private/var; without this, a correct layout is
  // reported as a leak.
  const verifyDir = fs.realpathSync(
    fs.mkdtempSync(
      path.join(
        os.tmpdir(),
        `amplify-bundle-verify-${manifest.name.replace(/[@/]/g, "-")}-`,
      ),
    ),
  );
  try {
    const artifactCopy = path.join(verifyDir, "artifact");
    // Hardlinked as well: the copy is only read, and this is most of the cost
    // (thousands of vendored files for a bundle-shaped adapter).
    copyPublishedTree(
      path.join(options.packageDir, options.artifactDir),
      artifactCopy,
      () => true,
      "link",
    );
    // The artifact's own package.json governs how Node treats its `.js`
    // files (`type: module`); a copy without it would be read as CommonJS.
    fs.writeFileSync(
      path.join(verifyDir, "package.json"),
      JSON.stringify({
        name: manifest.name,
        type: manifest.type ?? "commonjs",
      }),
    );

    // Nested layout, as `npm install --install-strategy=nested` (and, for
    // resolution purposes, pnpm) produce: each declared dependency at the root,
    // its own dependencies beneath it. From the artifact, only what the package
    // DECLARES is reachable; a transitive dependency of a dependency is not.
    // This is the strictest layout a real install yields — a hoisted install
    // can only make more reachable — so an import that passes here passes
    // everywhere, and one that relies on hoisting fails here.
    const consumerNodeModules = path.join(verifyDir, "node_modules");
    // Native packages declare one optional binary package per platform; a
    // consumer's install keeps only its own. Skip the others so they neither
    // copy nor warn. Both families name the platform as `<os>-<arch>`.
    const host = `${process.platform}-${process.arch}`;
    const otherPlatforms = (name: string) =>
      (name.startsWith("@esbuild/") || name.startsWith("@ast-grep/napi-")) &&
      !name.includes(host);
    for (const name of declared) {
      const source = resolvePackage(name, options.searchRoots);
      if (source === null) continue; // reported above
      const dest = path.join(consumerNodeModules, name);
      copyPublishedTree(
        source,
        dest,
        publishedFileFilter(source, options.searchRoots, otherPlatforms),
        "link",
      );
      const depManifest = readPackageJson(source);
      const transitive = [
        ...Object.keys(depManifest?.dependencies ?? {}),
        ...Object.keys(depManifest?.optionalDependencies ?? {}),
      ].filter((n) => !otherPlatforms(n));
      if (transitive.length > 0) {
        copyPackageWithDeps(transitive, {
          searchRoots: [source, ...options.searchRoots],
          destNodeModules: path.join(dest, "node_modules"),
          exclude: otherPlatforms,
          mode: "link",
        });
      }
    }

    // The probe is ordinary code shipped with this package; it runs from the
    // copy so that it, too, resolves nothing through the workspace.
    const probePath = path.join(verifyDir, "probe.mjs");
    fs.copyFileSync(
      fileURLToPath(
        new URL("./verify-outside-workspace.probe.mjs", import.meta.url),
      ),
      probePath,
    );
    const entries: readonly VerifyEntry[] = [
      options,
      ...(options.entries ?? []),
    ];
    for (const check of entries) {
      const expectations = {
        entry: path.join(artifactCopy, check.entry),
        layoutRoot: verifyDir,
        expectFunctions: check.expectFunctions,
        expectStrings: check.expectStrings,
        expectDefault: check.expectDefault,
        esbuild: manifest.dependencies?.esbuild,
      };
      const result = spawnSync(
        process.execPath,
        [probePath, JSON.stringify(expectations)],
        { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] },
      );
      if (result.status !== 0) {
        // Node prints the throw site and stack; the first "Error" line is the
        // cause, and is what a build log or test needs to see.
        const cause =
          result.stderr
            .split("\n")
            .find((line) => /^\w*Error\b/.test(line.trim())) ??
          result.stderr.trim();
        throw new Error(
          `${manifest.name}: ${check.entry} failed to load outside the workspace: ${cause.trim()}`,
        );
      }
    }
    options.also?.(artifactCopy);
  } finally {
    fs.rmSync(verifyDir, { recursive: true, force: true });
  }
}
