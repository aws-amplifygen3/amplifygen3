// Validates the `.amplify` bundle emitted by the OpenNext integration fixture.
// Run by the nextjs-opennext-integration workflow after `build:amplify`.
//
//   node scripts/output-tests/opennext.mjs [amplifyDir]
//
// The fixture (packages/nextjs/test/opennext/fixtures/integration-test-fixture)
// exercises immutable /_next/static assets, image optimization, config
// redirects (308 /old-home, 307 /promo, and redirects with path params), static
// 404/500 error pages, and SSR/ISR/dynamic/API routes served by compute.
// OpenNext also emits a separate `middleware` compute alongside `default`.

import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  redirectTargets,
  findRoute,
  serve,
  test,
  testAsync,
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

// The router substitutes only $N capture references in a redirect target, so a
// `:param` left in a target reaches the client as written.
test("writes redirect path params as capture references", () => {
  const redirects = redirectTargets(manifest);
  assert(
    redirects.some((r) => r.code === 308 && r.uri === "/products/$1"),
    "missing 308 redirect to /products/$1 (/old-products/:id)",
  );
  assert(
    redirects.some((r) => r.code === 301 && r.uri === "/products/$1?from=$1"),
    "missing 301 redirect to /products/$1?from=$1 (/item/:id)",
  );
  const raw = redirects.filter((r) =>
    /:[A-Za-z_]/.test(r.uri.replace(/^[a-z]+:/i, "")),
  );
  assert(
    raw.length === 0,
    `redirect targets keep :params: ${JSON.stringify(raw)}`,
  );
});

test("sends a redirect that uses a has value to the compute", () => {
  const via = findRoute(manifest, (r) => /\/via/.test(r.source));
  assert(via?.target?.kind === "compute", "/via should target the compute");
  assert(
    via.condition?.key === "ref",
    "/via should keep its has query condition",
  );
  assert(via.fallback === undefined, "/via must have no fallback");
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

await serve(amplifyDir, async (base, log) => {
  const location = async (path) => {
    const res = await fetch(`${base}${path}`, { redirect: "manual" });
    return { status: res.status, location: res.headers.get("location") };
  };
  for (const [path, status, target] of [
    ["/old-products/42", 308, "/products/42"],
    ["/catalog/7/a", 307, "/products/7/a"],
    // No optional segment: the compute answers, as Next.js does.
    ["/catalog", 307, "/products"],
    ["/item/9", 301, "/products/9?from=9"],
  ]) {
    await testAsync(`${path} redirects ${status} to ${target}`, async () => {
      const res = await location(path);
      assert(
        res.status === status && res.location === target,
        `${path} -> ${res.status} ${res.location}\n${log()}`,
      );
    });
  }
  await testAsync("/via?ref=5 is redirected by the compute", async () => {
    const res = await location("/via?ref=5");
    assert(
      res.status === 307 && /\/products\/5(\?|$)/.test(res.location ?? ""),
      `/via?ref=5 -> ${res.status} ${res.location}\n${log()}`,
    );
  });
});

finish("opennext");
