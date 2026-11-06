// Validates the `.amplify` bundle emitted by the Next.js integration fixture.
// Run by the nextjs-integration workflow after the fixture build.
//
//   node scripts/output-tests/nextjs.mjs [amplifyDir]
//
// The fixture (packages/nextjs/test/fixtures/integration-test-fixture) exercises
// immutable /_next/static assets, config redirects (308 /old-home, 307 /promo),
// a /rewritten-ssr rewrite, and SSR/ISR/dynamic/API routes served by compute.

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

console.log(`nextjs .amplify output — ${amplifyDir}`);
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

test("emits a route for the /rewritten-ssr rewrite", () => {
  const rewrite = findRoute(
    manifest,
    (r) => /rewritten-ssr/.test(r.source) && r.target?.kind === "compute",
  );
  assert(rewrite, "no route for the /rewritten-ssr rewrite");
});

test("routes API + SSR/ISR/dynamic pages to compute", () => {
  for (const segment of ["revalidate", "ssr", "isr", "dynamic", "products"]) {
    const route = findRoute(
      manifest,
      (r) => new RegExp(segment).test(r.source) && r.target?.kind === "compute",
    );
    assert(route, `no compute route for /${segment}`);
  }
});

finish("nextjs");
