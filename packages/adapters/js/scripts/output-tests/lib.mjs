// Shared harness for the adapter `.amplify` output tests.
//
// These tests run in the GitHub Actions VM (see .github/workflows/
// <adapter>-integration.yml) AFTER the integration fixture has been built with
// the PR's adapter. They read ONLY the emitted `.amplify` bundle — never the
// adapter source — so they exercise the exact artifact a deployment consumes.
//
// Zero runtime dependencies: only Node built-ins, so the workflow can run them
// standalone without installing anything into the adapter or fixture.

import * as fs from "node:fs";
import * as path from "node:path";

const RESET = "\x1b[0m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";

let passed = 0;
let failed = 0;

export function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ${GREEN}✓${RESET} ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ${RED}✗ ${name}${RESET}`);
    console.log(`    ${RED}${(err && err.message) || err}${RESET}`);
  }
}

export function assert(condition, message) {
  if (!condition) throw new Error(message || "assertion failed");
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(
      `${message || "values differ"} — expected ${JSON.stringify(
        expected,
      )}, got ${JSON.stringify(actual)}`,
    );
  }
}

// Resolves the `.amplify` directory: an explicit CLI arg wins, otherwise
// AMPLIFY_OUTPUT_DIR, otherwise `.amplify` under the current working directory
// (the workflow runs these from the fixture dir).
export function resolveAmplifyDir() {
  const fromArg = process.argv[2];
  const base =
    fromArg ??
    process.env.AMPLIFY_OUTPUT_DIR ??
    path.join(process.cwd(), ".amplify");
  return path.resolve(base);
}

// Loads and structurally validates the manifest, mirroring the deployment-manifest
// emulator's loadManifest(): the file must exist, be valid JSON, and carry the
// shape the emulator relies on before it will serve the bundle.
export function loadManifest(amplifyDir) {
  const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
  assert(
    fs.existsSync(manifestPath),
    `deployment-manifest.json not found at ${manifestPath}`,
  );

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (err) {
    throw new Error(
      `deployment-manifest.json is not valid JSON: ${(err && err.message) || err}`,
    );
  }
  return manifest;
}

const ROUTE_TARGET_KINDS = new Set([
  "headers",
  "static",
  "compute",
  "redirect",
  "rewrite",
  "imageOptimization",
]);

export function isManagedCompute(compute) {
  return (
    typeof compute === "object" &&
    compute !== null &&
    "runtime" in compute &&
    "directory" in compute &&
    "entrypoint" in compute
  );
}

// The checks every adapter's `.amplify` output must satisfy, factored out so each
// framework test starts from the same baseline (manifest + static + compute)
// before layering on its fixture-specific assertions.
export function runSharedManifestChecks(manifest, amplifyDir) {
  test("manifest is version 1", () => {
    assertEqual(manifest.version, 1, "manifest version");
  });

  test("manifest declares at least one route", () => {
    assert(Array.isArray(manifest.routes), "routes must be an array");
    assert(manifest.routes.length > 0, "routes must not be empty");
  });

  test("every route has a valid target/fallback kind", () => {
    for (const route of manifest.routes) {
      assert(typeof route.source === "string", "route.source must be a string");
      // A fallback is required only where the target can miss at the edge: a
      // static or rewrite target without a condition. `headers` routes are
      // non-terminal, conditioned routes fall through to later routes by design
      // when the condition fails, and a compute target cannot miss.
      const kind = route.target?.kind;
      const needsFallback =
        (kind === "static" || kind === "rewrite") && !route.condition;
      if (needsFallback) {
        assert(route.fallback, `route ${route.source} missing fallback`);
      }
      for (const t of [route.target, route.fallback]) {
        if (!t) continue;
        assert(
          ROUTE_TARGET_KINDS.has(t.kind),
          `route ${route.source} has invalid target kind "${t.kind}"`,
        );
      }
    }
  });

  // The emulator compiles each route.source with `new RegExp(...)` and SILENTLY
  // SKIPS any that throw — so an uncompilable source means the route never
  // matches at request time, with no error. Fail loudly here instead.
  test("every route source compiles as a regex", () => {
    for (const route of manifest.routes) {
      try {
        new RegExp(route.source);
      } catch (err) {
        throw new Error(
          `route source does not compile: ${route.source} (${(err && err.message) || err})`,
        );
      }
    }
  });

  // Every compute target/fallback names a compute the manifest declares —
  // otherwise the emulator proxies to a compute that was never started (502).
  test("every compute route resolves to a declared compute", () => {
    for (const route of manifest.routes) {
      for (const t of [route.target, route.fallback]) {
        if (!t || t.kind !== "compute") continue;
        assert(
          manifest.compute[t.computeName],
          `route ${route.source} targets undeclared compute "${t.computeName}"`,
        );
      }
    }
  });

  // A rewrite that points at a concrete static file (e.g. "/index.html") must
  // resolve to a file under staticAssets, or the emulator serves a 404 for a
  // route that looked like it would succeed.
  test("every rewrite to a static file resolves on disk", () => {
    for (const route of manifest.routes) {
      for (const t of [route.target, route.fallback]) {
        if (!t || t.kind !== "rewrite") continue;
        const uri = (t.targetUri ?? "").split("?")[0];
        if (!path.extname(uri)) continue;
        const filePath = path.join(amplifyDir, manifest.staticAssets, uri);
        assert(
          fs.existsSync(filePath),
          `route ${route.source} rewrites to missing static file: ${filePath}`,
        );
      }
    }
  });

  test("staticAssets points at an existing directory", () => {
    assert(
      typeof manifest.staticAssets === "string" && manifest.staticAssets,
      "staticAssets must be a non-empty string",
    );
    const staticDir = path.join(amplifyDir, manifest.staticAssets);
    assert(fs.existsSync(staticDir), `static dir not found: ${staticDir}`);
    assert(
      fs.statSync(staticDir).isDirectory(),
      `staticAssets is not a directory: ${staticDir}`,
    );
  });

  // Framework adapters name their compute `default`; the Node.js adapter names
  // it after the declared server. Require at least one managed compute here and
  // leave the name to each adapter's own test.
  test("declares at least one managed compute", () => {
    assert(manifest.compute, "manifest.compute missing");
    const managed = Object.values(manifest.compute).filter(isManagedCompute);
    assert(managed.length > 0, "no managed compute entry in manifest.compute");
  });

  test("every managed compute entrypoint exists on disk", () => {
    for (const [name, compute] of Object.entries(manifest.compute)) {
      if (!isManagedCompute(compute)) continue;
      const entrypoint = path.join(
        amplifyDir,
        compute.directory,
        compute.entrypoint,
      );
      assert(
        fs.existsSync(entrypoint),
        `compute "${name}" entrypoint not found: ${entrypoint}`,
      );
    }
  });
}

// Prints the summary and exits non-zero on any failure, so the workflow step
// fails the job when the emitted bundle is wrong.
export function finish(adapter) {
  console.log("");
  if (failed > 0) {
    console.log(
      `${RED}${adapter} .amplify tests: ${failed} failed, ${passed} passed${RESET}`,
    );
    process.exit(1);
  }
  console.log(`${GREEN}${adapter} .amplify tests: ${passed} passed${RESET}`);
}

// Small route-search helpers used by the per-adapter tests.
export function findRoute(manifest, predicate) {
  return manifest.routes.find(predicate);
}

export function redirectTargets(manifest) {
  return manifest.routes
    .filter((r) => r.target && r.target.kind === "redirect")
    .map((r) => ({ code: r.target.statusCode, uri: r.target.targetUri }));
}
