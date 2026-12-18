// Validates the `.amplify` bundle emitted by the SvelteKit integration fixture.
// Run by the sveltekit-integration workflow after the fixture build.
//
//   node scripts/output-tests/sveltekit.mjs [amplifyDir]
//
// The fixtures exercise immutable assets under the configured TEST_APP_DIR,
// literal prerendered URL paths, and the remaining SSR pages / API / redirects.

import * as fs from "node:fs";
import * as path from "node:path";
import { checkStreams } from "./sveltekit-streams.mjs";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  findRoute,
  test,
  assert,
  assertEqual,
  finish,
  serve,
  testAsync,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);
const appDir = process.env.TEST_APP_DIR || "_app";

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

test(`serves hashed SvelteKit assets immutably (/${appDir})`, () => {
  const staticRoute = findRoute(
    manifest,
    (r) =>
      r.target?.kind === "static" &&
      new RegExp(r.source).test(`/${appDir}/immutable/entry/app.js`),
  );
  assert(staticRoute, `no /${appDir} static route`);
  assert(
    staticRoute.target.cacheControl?.includes("immutable"),
    `/${appDir} should be immutable`,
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

await serve(amplifyDir, async (base) => {
  for (const [urlPath, slug] of [
    ["/cases/normal", "normal"],
    ["/cases/release(1)", "release(1)"],
    ["/cases/file*", "file*"],
    ["/cases/[slug]", "[slug]"],
    ["/cases/%5Bslug%5D", "[slug]"],
  ]) {
    await testAsync(`serves the prerendered page for ${urlPath}`, async () => {
      const response = await fetch(`${base}${urlPath}`);
      assertEqual(response.status, 200, urlPath);
      const html = await response.text();
      const marker = /data-prerender-case="([^"]+)"/.exec(html)?.[1];
      assertEqual(marker, slug, `${urlPath} must serve its own page`);
    });
  }

  for (const urlPath of [
    "/cases/release1",
    "/cases/fileeeee",
    "/cases/unrelated",
  ]) {
    await testAsync(`returns 404 for ${urlPath}`, async () => {
      const response = await fetch(`${base}${urlPath}`);
      assertEqual(response.status, 404, urlPath);
      await response.body?.cancel();
    });
  }
  await testAsync(
    `serves built JavaScript under /${appDir} immutably`,
    async () => {
      const immutableDir = path.join(
        amplifyDir,
        manifest.staticAssets,
        appDir,
        "immutable",
      );
      const scripts = [];
      function collect(directory) {
        for (const entry of fs.readdirSync(directory, {
          withFileTypes: true,
        })) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory()) collect(file);
          else if (entry.isFile() && entry.name.endsWith(".js"))
            scripts.push(file);
        }
      }
      assert(fs.existsSync(immutableDir), `no built assets in ${immutableDir}`);
      collect(immutableDir);
      assert(scripts.length > 0, "no built JavaScript assets");
      for (const file of scripts) {
        const relative = path
          .relative(immutableDir, file)
          .split(path.sep)
          .join("/");
        const urlPath = `/${appDir}/immutable/${relative}`;
        const response = await fetch(`${base}${urlPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        assertEqual(response.status, 200, urlPath);
        assert(
          response.headers.get("cache-control")?.includes("immutable"),
          `${urlPath} should be immutable`,
        );
        const body = Buffer.from(await response.arrayBuffer());
        assert(
          body.equals(fs.readFileSync(file)),
          `${urlPath} must serve its built JavaScript`,
        );
      }
    },
  );
});

await checkStreams(amplifyDir, manifest);

finish("sveltekit");
