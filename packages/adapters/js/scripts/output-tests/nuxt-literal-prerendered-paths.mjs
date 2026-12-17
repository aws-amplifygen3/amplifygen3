// Checks the literal-prerendered-paths fixture served by the hosting emulator.
//
//   node scripts/output-tests/nuxt-literal-prerendered-paths.mjs [amplifyDir]
//
// The fixture prerenders URLs that contain `*` and `**`. Each one must be
// served by a route that matches that URL only: a file next to it keeps the
// route, cache policy and headers it would have had without the prerendered
// page.
import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  serve,
  testAsync,
  assertEqual,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);
runSharedManifestChecks(manifest, amplifyDir);

const PRERENDER_CACHE_CONTROL = "public, max-age=3600";
const staticFile = (file) =>
  fs.readFileSync(path.join(amplifyDir, manifest.staticAssets, file), "utf8");
const routeFor = (urlPath) =>
  manifest.routes.find((r) => new RegExp(r.source).test(urlPath));

await serve(amplifyDir, async (origin) => {
  for (const [urlPath, file, cors] of [
    ["/stars/file*.html", "stars/file*.html", null],
    ["/cors-stars/file*.html", "cors-stars/file*.html", "*"],
    ["/wild/**", "wild/**/index.html", null],
  ]) {
    await testAsync(
      `serves the prerendered ${urlPath} from its own static route`,
      async () => {
        const route = routeFor(urlPath);
        assertEqual(route?.target.kind, "static", `${urlPath} first route`);
        assertEqual(
          route?.target.cacheControl,
          PRERENDER_CACHE_CONTROL,
          `${urlPath} route cache-control`,
        );
        const response = await fetch(`${origin}${urlPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        assertEqual(response.status, 200, urlPath);
        assertEqual(
          response.headers.get("cache-control"),
          PRERENDER_CACHE_CONTROL,
          `${urlPath} HTTP cache-control`,
        );
        assertEqual(
          response.headers.get("access-control-allow-origin"),
          cors,
          `${urlPath} access-control-allow-origin`,
        );
        assertEqual(
          await response.text(),
          staticFile(file),
          `${urlPath} prerendered bytes`,
        );
      },
    );
  }

  // Files from `public/` next to the prerendered URLs. Under the CORS rule
  // they go to the server, as every other path under that rule does.
  for (const [urlPath, kind, cors] of [
    ["/stars/file-extra.html", "static", null],
    ["/stars/control.html", "static", null],
    ["/cors-stars/file-extra.html", "compute", "*"],
    ["/cors-stars/control.html", "compute", "*"],
    ["/wild/other.txt", "static", null],
    ["/wild/sub/deep.txt", "static", null],
  ]) {
    await testAsync(
      `keeps the prerender cache policy off ${urlPath}`,
      async () => {
        const route = routeFor(urlPath);
        assertEqual(route?.target.kind, kind, `${urlPath} first route`);
        assertEqual(
          route?.target.cacheControl,
          undefined,
          `${urlPath} route cache-control`,
        );
        const response = await fetch(`${origin}${urlPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        assertEqual(response.status, 200, urlPath);
        assertEqual(
          response.headers.get("cache-control"),
          null,
          `${urlPath} HTTP cache-control`,
        );
        assertEqual(
          response.headers.get("access-control-allow-origin"),
          cors,
          `${urlPath} access-control-allow-origin`,
        );
        assertEqual(
          await response.text(),
          staticFile(urlPath.slice(1)),
          `${urlPath} bytes`,
        );
      },
    );
  }
});
finish("nuxt literal prerendered paths");
