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

import { spawn } from "node:child_process";
import { fileURLToPath as toPath } from "node:url";
import { dirname as dirOf, join as joinPath } from "node:path";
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
// `staticOnly` is for output that deploys no compute at all, such as a Vite
// fixture without a server: the manifest must then declare an empty compute
// map, and routes may miss to the platform's 404 by design, so no fallback is
// required.
export function runSharedManifestChecks(
  manifest,
  amplifyDir,
  { requireCompute = true, staticOnly = false } = {},
) {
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
        !staticOnly &&
        (kind === "static" || kind === "rewrite") &&
        !route.condition;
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
  // it after the declared server. Require a managed compute unless a fixture
  // explicitly tests static output; leave naming to each adapter's own test.
  test("declares a managed compute when required", () => {
    assert(manifest.compute, "manifest.compute missing");
    const managed = Object.values(manifest.compute).filter(isManagedCompute);
    assert(
      staticOnly || !requireCompute || managed.length > 0,
      "no managed compute entry in manifest.compute",
    );
  });

  if (staticOnly) {
    test("declares an empty compute map", () => {
      assert(manifest.compute, "manifest.compute missing");
      assertEqual(
        Object.keys(manifest.compute).length,
        0,
        "compute entry count",
      );
    });
  }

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

// ---------------------------------------------------------------------------
// Serving the bundle. Manifest checks cannot see a request-time failure: a page
// the compute cannot render still has a valid route. `serve` starts the hosting
// emulator from the deployment-manifest workspace on the bundle, runs `fn` with
// a base URL, and stops it. The emulator and the compute log go to stderr when
// a check fails, so the job log shows the cause.
// ---------------------------------------------------------------------------

export async function serve(amplifyDir, fn, { port = 8123 } = {}) {
  const here = dirOf(toPath(import.meta.url));
  const emulator = joinPath(
    here,
    "..",
    "..",
    "packages",
    "deployment-manifest",
    "dist",
    "cjs",
    "emulator",
    "hosting-emulator.js",
  );
  const child = spawn(
    process.execPath,
    [emulator, "--output-dir", amplifyDir, "--port", String(port)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  let up = false;
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  while (Date.now() < deadline && !exited) {
    try {
      const r = await fetch(`${base}/`, { signal: AbortSignal.timeout(2000) });
      if (r.status < 500) {
        up = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  try {
    if (!up) {
      throw new Error(
        exited
          ? `emulator exited before serving (code ${child.exitCode}, signal ${child.signalCode})\n${log}`
          : `emulator did not come up on ${base} within 60s\n${log}`,
      );
    }
    await fn(base, () => log);
  } finally {
    // The child may already be gone (crashed on startup, port taken); waiting
    // on `exit` then would hang until the job times out.
    if (child.exitCode === null && child.signalCode === null) {
      const childExited = new Promise((r) => child.once("exit", r));
      // Escalate if SIGTERM is ignored; cleared on exit so the pending timer
      // does not hold the event loop open after a successful run.
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 10_000);
      child.kill("SIGTERM");
      try {
        await childExited;
      } finally {
        clearTimeout(killTimer);
      }
    }
  }
}

export async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ${GREEN}✓${RESET} ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ${RED}✗ ${name}${RESET}`);
    console.log(`    ${RED}${(err && err.message) || err}${RESET}`);
  }
}
