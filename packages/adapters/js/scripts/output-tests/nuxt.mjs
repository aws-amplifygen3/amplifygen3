// Validates the `.amplify` bundle emitted by the Nuxt integration fixture.
// Run by the nuxt-integration workflow after the fixture build.
//
//   node scripts/output-tests/nuxt.mjs [amplifyDir]
//
// The fixture (packages/nuxt/test/fixtures/integration-test-fixture) exercises
// immutable /_nuxt assets, routeRules redirects (307 /old-home, 301 /promo),
// ISR (/products, s-maxage=60), SWR (/blog, s-maxage=300), a custom header
// route (/headers), a prerendered /about page, and a named catch-all server
// handler (/api/named/**) under an /api/** header rule.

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
  serve,
  testAsync,
  assertEqual,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`nuxt .amplify output — ${amplifyDir}`);
runSharedManifestChecks(manifest, amplifyDir);

test("serves hashed Nuxt assets immutably (/_nuxt)", () => {
  const staticRoute = findRoute(
    manifest,
    (r) => /_nuxt/.test(r.source) && r.target?.kind === "static",
  );
  assert(staticRoute, "no /_nuxt static route");
  assert(
    staticRoute.target.cacheControl?.includes("immutable"),
    "/_nuxt should be immutable",
  );
});

test("emits the routeRules redirects (307 /old-home, 301 /promo)", () => {
  const redirects = redirectTargets(manifest);
  assert(
    redirects.some((r) => r.code === 307 && r.uri === "/"),
    "missing 307 redirect to /",
  );
  assert(
    redirects.some((r) => r.code === 301 && r.uri === "/products/1"),
    "missing 301 redirect to /products/1",
  );
});

// ISR/SWR cache-control comes from the compute response, where Nitro merges
// the matching rules; the manifest routes leave it to the origin (see
// ManifestGenerator). Checked end to end in the serve block below.
for (const [urlPath, isRoute] of [
  ["/products/1", (r) => new RegExp(r.source).test("/products/1")],
  ["/blog", (r) => /\^\/blog\$/.test(r.source)],
]) {
  test(`routes ${urlPath} to the compute without a manifest cache-control`, () => {
    const route = findRoute(manifest, isRoute);
    assert(route, `no ${urlPath} route`);
    assertEqual(route.target?.kind, "compute", `${urlPath} target`);
    assert(
      !Object.keys(route.headers ?? {}).some(
        (key) => key.toLowerCase() === "cache-control",
      ),
      `${urlPath} manifest route should not set cache-control`,
    );
  });
}

test("attaches the custom header to /headers", () => {
  const headers = findRoute(manifest, (r) => /headers/.test(r.source));
  assert(headers, "no /headers route");
  assert(
    headers.headers?.["x-fixture-header"] === "nuxt",
    "/headers should carry x-fixture-header: nuxt",
  );
});

test("prerenders /about as a static asset", () => {
  const aboutHtml = path.join(
    amplifyDir,
    manifest.staticAssets,
    "about",
    "index.html",
  );
  assert(fs.existsSync(aboutHtml), `/about not prerendered: ${aboutHtml}`);
});

const parameterHtml = fs.readFileSync(
  path.join(amplifyDir, manifest.staticAssets, "parameters/42/index.html"),
  "utf8",
);
await serve(amplifyDir, async (base) => {
  for (const [urlPath, directive, label] of [
    ["/products/1", "s-maxage=60", "ISR (isr: 60)"],
    ["/blog", "s-maxage=300", "SWR (swr: 300)"],
  ]) {
    await testAsync(
      `serves ${urlPath} with the ${label} cache-control`,
      async () => {
        const response = await fetch(`${base}${urlPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        const cacheControl = response.headers.get("cache-control") ?? "";
        assert(
          cacheControl.includes(directive),
          `${urlPath} cache-control was "${cacheControl}", expected ${directive}`,
        );
        await response.body?.cancel();
      },
    );
  }

  for (const [urlPath, status, location] of [
    ["/old-products/a/b?x=1", 301, "/products/a/b?x=1"],
    ["/old-docs/a", 307, "https://example.com/docs/a"],
  ]) {
    await testAsync(
      `expands the wildcard redirect for ${urlPath}`,
      async () => {
        const response = await fetch(`${base}${urlPath}`, {
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        assertEqual(response.status, status, urlPath);
        assertEqual(response.headers.get("location"), location, urlPath);
        await response.body?.cancel();
      },
    );
  }

  for (const urlPath of ["/parameters/42", "/parameters/42/"]) {
    await testAsync(
      `serves ${urlPath} statically with its named rule header`,
      async () => {
        const route = manifest.routes.find((r) =>
          new RegExp(r.source).test(urlPath),
        );
        assertEqual(route?.target.kind, "static", `${urlPath} first route`);
        assertEqual(
          route?.headers?.["x-parameter-rule"],
          "applied",
          `${urlPath} route header`,
        );
        const response = await fetch(`${base}${urlPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        assertEqual(response.status, 200, urlPath);
        assertEqual(
          response.headers.get("x-parameter-rule"),
          "applied",
          urlPath,
        );
        assertEqual(
          await response.text(),
          parameterHtml,
          `${urlPath} static bytes`,
        );
      },
    );
  }
  await testAsync(
    "does not apply the named rule to /parameters/42/extra",
    async () => {
      const urlPath = "/parameters/42/extra";
      const route = manifest.routes.find((r) =>
        new RegExp(r.source).test(urlPath),
      );
      assert(
        !route?.headers?.["x-parameter-rule"],
        "extra segment matched the named rule",
      );
      const response = await fetch(`${base}${urlPath}`, {
        signal: AbortSignal.timeout(10_000),
      });
      assertEqual(response.status, 404, urlPath);
      assertEqual(response.headers.get("x-parameter-rule"), null, urlPath);
      assert(
        (await response.text()) !== parameterHtml,
        "extra segment served the prerendered page",
      );
    },
  );

  for (const [urlPath, slug, query] of [
    ["/api/named/a/b?x=1&x=2", "a/b", { x: ["1", "2"] }],
    ["/api/named/one", "one", {}],
    ["/api/named/one/", "one", {}],
  ]) {
    await testAsync(
      `sends the named catch-all ${urlPath} straight to the compute`,
      async () => {
        const route = manifest.routes.find((r) =>
          new RegExp(r.source).test(urlPath.split("?")[0]),
        );
        assertEqual(route?.target.kind, "compute", `${urlPath} first route`);
        const response = await fetch(`${base}${urlPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        assertEqual(response.status, 200, urlPath);
        // The handler's value, not the one from the `/api/**` rule.
        assertEqual(
          response.headers.get("x-route-origin"),
          "handler",
          `${urlPath} x-route-origin`,
        );
        const body = await response.json();
        assertEqual(body.slug, slug, `${urlPath} slug`);
        assertEqual(
          JSON.stringify(body.query),
          JSON.stringify(query),
          `${urlPath} query`,
        );
      },
    );
  }
  await testAsync(
    "keeps the /api/** rule header on other API paths",
    async () => {
      const response = await fetch(`${base}/api/hello`, {
        signal: AbortSignal.timeout(10_000),
      });
      assertEqual(response.status, 200, "/api/hello");
      assertEqual(
        response.headers.get("x-route-origin"),
        "default-rule",
        "/api/hello x-route-origin",
      );
      await response.body?.cancel();
    },
  );
});

finish("nuxt");
