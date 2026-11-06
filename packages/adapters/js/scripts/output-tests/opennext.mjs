// Validates the `.amplify` bundle emitted by the OpenNext integration fixture.
// Run by the nextjs-opennext-integration workflow after `build:amplify`.
//
//   node scripts/output-tests/opennext.mjs [amplifyDir]
//
// The fixture (packages/nextjs/test/opennext/fixtures/integration-test-fixture)
// exercises immutable /_next/static assets, image optimization, config
// redirects (308 /old-home, 307 /promo), static 404/500 error pages, and
// SSR/ISR/dynamic/API routes served by compute. OpenNext also emits a separate
// `middleware` compute alongside `default`.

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

console.log(`opennext .amplify output — ${amplifyDir}`);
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

test("serves hashed static assets immutably (/_next/static)", () => {
  const staticRoute = findRoute(
    manifest,
    (r) => /_next\/static/.test(r.source) && r.target?.kind === "static",
  );
  assert(staticRoute, "no /_next/static route");
  assert(
    staticRoute.target.cacheControl?.includes("immutable"),
    "/_next/static should be immutable",
  );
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

test("emits the config redirects (308 /old-home, 307 /promo)", () => {
  const redirects = redirectTargets(manifest);
  assert(
    redirects.some((r) => r.code === 308 && r.uri === "/"),
    "missing 308 redirect to /",
  );
  assert(
    redirects.some((r) => r.code === 307 && r.uri === "/products/1"),
    "missing 307 redirect to /products/1",
  );
});

test("serves error pages as static with their status codes", () => {
  const notFound = findRoute(
    manifest,
    (r) => r.source.includes("404") && r.target?.kind === "static",
  );
  const serverError = findRoute(
    manifest,
    (r) => r.source.includes("500") && r.target?.kind === "static",
  );
  assert(
    notFound?.statusCode === 404,
    "no static 404 route with statusCode 404",
  );
  assert(
    serverError?.statusCode === 500,
    "no static 500 route with statusCode 500",
  );
});

test("routes SSR/ISR/dynamic pages + API to compute", () => {
  for (const segment of ["ssr", "isr", "dynamic", "products", "revalidate"]) {
    const route = findRoute(
      manifest,
      (r) => new RegExp(segment).test(r.source) && r.target?.kind === "compute",
    );
    assert(route, `no compute route for /${segment}`);
  }
});

finish("opennext");
