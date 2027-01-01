// Validates the `.amplify` bundle emitted by the Next.js integration fixture.
// Run by the nextjs-integration workflow after the fixture build.
//
//   node scripts/output-tests/nextjs.mjs [amplifyDir]
//
// The fixture (packages/nextjs/test/fixtures/integration-test-fixture) exercises
// immutable /_next/static assets, config redirects (308 /old-home, 307 /promo,
// 308 /old-products/:id), a /rewritten-ssr rewrite, and SSR/ISR/dynamic/API
// routes served by compute.

import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  findRoute,
  test,
  testAsync,
  assert,
  assertEqual,
  serve,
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

// Expected values are what `next start` answers for the same build.
await serve(amplifyDir, async (base) => {
  for (const [urlPath, status, location] of [
    ["/old-home", 308, "/"],
    ["/old-home?utm=1", 308, "/?utm=1"],
    ["/promo?tag=a&tag=b", 307, "/products/1?tag=a&tag=b"],
    ["/old-products/7", 308, "/products/7?ref=old"],
    ["/old-products/7?utm=1", 308, "/products/7?utm=1&ref=old"],
    ["/old-products/7?ref=new", 308, "/products/7?ref=old"],
  ]) {
    await testAsync(`redirects ${urlPath} as Next does`, async () => {
      const response = await fetch(`${base}${urlPath}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      assertEqual(response.status, status, urlPath);
      assertEqual(response.headers.get("location"), location, urlPath);
      await response.body?.cancel();
    });
  }
});

finish("nextjs");
