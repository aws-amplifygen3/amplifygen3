// Validates the `.amplify` bundle emitted by the Astro integration fixture.
// Run by the astro-integration workflow after the fixture build.
//
//   node scripts/output-tests/astro.mjs [amplifyDir]
//
// The fixture (packages/astro/test/fixtures/integration-test-fixture) exercises
// image optimization, config redirects (/old-home, /promo), an SSR page, a
// dynamic /products/[id] page, and a prerendered home page.

import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  redirectTargets,
  findRoute,
  test,
  assert,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`astro .amplify output — ${amplifyDir}`);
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

test("exposes image optimization + webp image settings", () => {
  const img = findRoute(
    manifest,
    (r) => r.target?.kind === "imageOptimization",
  );
  assert(img, "no imageOptimization route emitted");
  assert(manifest.imageSettings, "missing imageSettings");
  assert(
    manifest.imageSettings.formats?.includes("image/webp"),
    "imageSettings should allow image/webp",
  );
});

test("emits the config redirects (/old-home -> /, /promo -> /products/1)", () => {
  const uris = redirectTargets(manifest).map((r) => r.uri);
  assert(uris.includes("/"), "missing redirect to /");
  assert(uris.includes("/products/1"), "missing redirect to /products/1");
});

test("routes the SSR page to compute", () => {
  const ssr = findRoute(
    manifest,
    (r) => /ssr/.test(r.source) && r.target?.kind === "compute",
  );
  assert(ssr, "no compute route for /ssr");
});

test("routes the dynamic product page to compute", () => {
  const product = findRoute(
    manifest,
    (r) => /products/.test(r.source) && r.target?.kind === "compute",
  );
  assert(product, "no compute route for /products/[id]");
});

test("prerenders the home page as a static asset", () => {
  const indexHtml = path.join(amplifyDir, manifest.staticAssets, "index.html");
  assert(fs.existsSync(indexHtml), `home page not prerendered: ${indexHtml}`);
});

finish("astro");
