// Validates the `.amplify` bundle emitted by the Node.js adapter's static-with-api
// fixture. Run by the nodejs-integration workflow after the fixture build.
//
//   node scripts/output-tests/nodejs.mjs [amplifyDir]
//
// The fixture (packages/nodejs/test/fixtures/static-with-api) declares one
// server, `api`, reachable under /api, with `public/` as its static directory.
// Expected shape: the compute route for /api ordered first, then a static
// catch-all; `public/index.html` copied into the static directory.

import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  test,
  assert,
  assertEqual,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`nodejs .amplify output — ${amplifyDir}`);
runSharedManifestChecks(manifest, amplifyDir);

test("declares the api compute", () => {
  const names = Object.keys(manifest.compute ?? {});
  assert(
    names.includes("api"),
    `expected a compute named "api", got ${JSON.stringify(names)}`,
  );
});

test("routes /api to the compute, ahead of the static catch-all", () => {
  const computeIndex = manifest.routes.findIndex(
    (r) => r.target?.kind === "compute" && r.target?.computeName === "api",
  );
  const staticIndex = manifest.routes.findIndex(
    (r) => r.target?.kind === "static",
  );
  assert(computeIndex >= 0, "no compute route targeting api");
  assert(staticIndex >= 0, "no static route");
  assert(
    computeIndex < staticIndex,
    "compute route must precede the static catch-all (first-match-wins)",
  );
  const compute = manifest.routes[computeIndex];
  assert(
    /\/api/.test(compute.source),
    `compute route source should cover /api, got ${compute.source}`,
  );
});

test("copies the static directory", () => {
  const staticDir = path.join(amplifyDir, manifest.staticAssets ?? "static");
  assert(
    fs.existsSync(path.join(staticDir, "index.html")),
    "public/index.html was not copied into the static directory",
  );
  assert(
    fs.existsSync(path.join(staticDir, "about.html")),
    "public/about.html was not copied into the static directory",
  );
});

test("compute entrypoint exists", () => {
  const api = manifest.compute?.api;
  const entry = path.join(
    amplifyDir,
    api?.directory ?? "compute/api",
    api?.entrypoint ?? "index.js",
  );
  assert(fs.existsSync(entry), `compute entrypoint missing: ${entry}`);
  assertEqual(api?.runtime, "NodeJs-24.x", "compute runtime");
});

finish("nodejs");
