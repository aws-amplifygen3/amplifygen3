// Packs every publishable workspace into a publish-ready tarball.
//
// `npm pack` and `npm publish` produce the same file, so the tarballs written
// here are byte-for-byte what any registry receives: the internal test registry
// now, npmjs.org at GA. The manifest records each tarball's sha256 so a later
// publish can prove it is shipping the tested bytes.
//
// Output (under the repository's `build/` directory, which the CI build
// publishes as its artifact):
//
//   build/registry-tarballs/<scope>-<name>-<version>.tgz   one per package
//   build/registry-tarballs/manifest.json                   { packages: [...] }
//
// Packages are listed in dependency order (a package after everything it
// depends on), so a publisher that walks the manifest top to bottom never
// publishes an adapter before the library it declares.
//
// Runs as the root `posttest` script. In CI (the hosted CI sets `CI`; the
// internal release build sets `BRAZIL_PACKAGE_NAME` and never `CI`) a passing
// `npm test` emits the tarballs as its artifact. Locally it is a no-op, so an
// `npm test` loop does not pay for packing tens of megabytes it will not use;
// `npm run pack:registry` (`--force`) packs on demand. Pass `--out <dir>` to
// write elsewhere.
//
// Because the gate turns a missing artifact into a silent non-event, every
// consumer of build/registry-tarballs/ must assert manifest.json exists rather
// than assume it: the release workflow does so right after `npm test`, and the
// publish and verify scripts refuse to run without it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildOrder, npm, packages } from "./build-workspaces.mjs";

const DEFAULT_OUT = join("build", "registry-tarballs");

/** `npm pack`'s file name for a package: `@scope/name` -> `scope-name`. */
export function tarballSlug(name) {
  return name.replace(/^@/, "").replace("/", "-");
}

/** Workspaces to pack, in dependency order. Private workspaces never publish. */
export function publishableInOrder() {
  return buildOrder()
    .map((name) => packages.get(name))
    .filter(({ manifest }) => manifest.private !== true);
}

/**
 * Packs the publishable workspaces into `outDir` and writes `manifest.json`.
 * `only` restricts packing to the named workspaces (still in dependency
 * order); it exists so a test can exercise the pipeline on a small package
 * without paying for the multi-megabyte adapters.
 */
export function packRegistryTarballs(outDir, { only } = {}) {
  // Clear only what this script writes. A recursive delete of `outDir` would
  // make `--out .` or `--out build` remove the repository or the whole CI
  // artifact tree, so refuse any directory holding files we did not produce.
  if (existsSync(outDir)) {
    const foreign = readdirSync(outDir).filter(
      (f) => f !== "manifest.json" && !f.endsWith(".tgz"),
    );
    if (foreign.length > 0) {
      throw new Error(
        `${outDir} holds files this script does not manage: ${foreign.join(", ")}`,
      );
    }
    for (const f of readdirSync(outDir)) rmSync(join(outDir, f));
  } else {
    mkdirSync(outDir, { recursive: true });
  }

  const entries = [];
  const selected = publishableInOrder().filter(
    ({ manifest }) => only === undefined || only.includes(manifest.name),
  );
  for (const { dir, manifest } of selected) {
    const expected = `${tarballSlug(manifest.name)}-${manifest.version}.tgz`;
    // `--ignore-scripts` so packing observes the built artifact instead of
    // triggering a lifecycle script that could rebuild it mid-pack. The build
    // already ran (`pretest`). This is also what makes the manifest's sha256
    // meaningful: `npm publish` runs `prepare`, `prepack` and `prepublishOnly`
    // before packing and `postpack` before upload, so the bytes it ships equal
    // the bytes packed here only while no publishable workspace declares any
    // of the four. The repo-check test enforces that.
    // `--json` is deliberately not used: its report lists every file in the
    // tarball, over a megabyte for an adapter, and only the file name is
    // needed, which npm derives from name and version.
    execFileSync(
      npm.command,
      [
        ...npm.prefix,
        "pack",
        "--ignore-scripts",
        "--silent",
        "--pack-destination",
        outDir,
      ],
      { cwd: dir, stdio: ["ignore", "ignore", "inherit"] },
    );
    if (!existsSync(join(outDir, expected))) {
      throw new Error(`${manifest.name}: npm pack did not write ${expected}`);
    }
    const bytes = readFileSync(join(outDir, expected));
    entries.push({
      name: manifest.name,
      version: manifest.version,
      file: expected,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    });
  }

  // The directory was emptied above, so anything unlisted here was written by
  // `npm pack` itself in this run — a tarball whose name npm derived
  // differently from `expected`, which the per-package check would have
  // caught, or an extra file we did not ask for. Either way the manifest
  // would not account for every tarball a publisher finds, so refuse.
  const unlisted = readdirSync(outDir).filter(
    (f) => f.endsWith(".tgz") && !entries.some((e) => e.file === f),
  );
  if (unlisted.length > 0) {
    throw new Error(`unexpected tarballs in ${outDir}: ${unlisted.join(", ")}`);
  }

  const manifest = { packages: entries };
  writeFileSync(
    join(outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

// Run when executed directly, not when imported for its exports. Real paths,
// for the reasons given in build-workspaces.mjs.
const invokedDirectly =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) ===
    realpathSync(fileURLToPath(import.meta.url));

/** True under the hosted CI (`CI`) or the internal release build. */
export function isCiBuild(env = process.env) {
  return Boolean(env.CI) || Boolean(env.BRAZIL_PACKAGE_NAME);
}

if (invokedDirectly) {
  const force = process.argv.includes("--force");
  if (!force && !isCiBuild()) {
    console.log(
      "registry tarballs: skipped outside CI (run `npm run pack:registry` to pack locally)",
    );
    process.exit(0);
  }
  const outFlag = process.argv.indexOf("--out");
  const outDir = resolve(
    outFlag === -1 ? DEFAULT_OUT : (process.argv[outFlag + 1] ?? DEFAULT_OUT),
  );
  const { packages: entries } = packRegistryTarballs(outDir);
  console.log(`\nregistry tarballs: ${outDir}`);
  for (const e of entries) {
    const kb = (e.size / 1024).toFixed(0);
    console.log(
      `  ${e.name.padEnd(40)} ${e.version.padEnd(10)} ${kb.padStart(6)} KB  sha256 ${e.sha256.slice(0, 12)}…`,
    );
  }
}
