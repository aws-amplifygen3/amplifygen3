// Validates the `.amplify` bundle emitted by the SvelteKit integration fixture.
// Run by the sveltekit-integration workflow after the fixture build.
//
//   node scripts/output-tests/sveltekit.mjs [amplifyDir]
//
// The fixture (packages/sveltekit/test/fixtures/integration-test-fixture)
// exercises immutable /_app assets, a prerendered /about page, and a catch-all
// route that sends the remaining SSR pages / API / redirects to compute.

import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  findRoute,
  test,
  assert,
  assertEqual,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`sveltekit .amplify output — ${amplifyDir}`);
runSharedManifestChecks(manifest, amplifyDir);

test("catch-all route is ordered last", () => {
  const catchAll = findRoute(manifest, (r) => r.source === "^/.*$");
  if (catchAll) {
    assert(
      manifest.routes.indexOf(catchAll) === manifest.routes.length - 1,
      "catch-all route must be last (first-match-wins)",
    );
  }
});

test("serves hashed SvelteKit assets immutably (/_app)", () => {
  const staticRoute = findRoute(
    manifest,
    (r) => /_app/.test(r.source) && r.target?.kind === "static",
  );
  assert(staticRoute, "no /_app static route");
  assert(
    staticRoute.target.cacheControl?.includes("immutable"),
    "/_app should be immutable",
  );
});

test("prerenders /about as a static asset route and file", () => {
  const about = findRoute(
    manifest,
    (r) => /about/.test(r.source) && r.target?.kind === "static",
  );
  assert(about, "no static route for /about");

  const aboutHtml = path.join(amplifyDir, manifest.staticAssets, "about.html");
  assert(fs.existsSync(aboutHtml), `/about not prerendered: ${aboutHtml}`);
});

test("routes remaining traffic (SSR pages, API, redirects) to compute", () => {
  const catchAll = findRoute(manifest, (r) => r.source === "^/.*$");
  assert(catchAll, "no catch-all route");
  assertEqual(
    catchAll.target?.kind,
    "compute",
    "catch-all should target compute",
  );
});

finish("sveltekit");
