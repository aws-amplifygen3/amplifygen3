// Runs against the paths-base fixture built with TEST_BASE=/app.
import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  serve,
  test,
  testAsync,
  assert,
  assertEqual,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);
const base = process.env.TEST_BASE ?? "/app";
const appDir = process.env.TEST_APP_DIR || "_app";
const staticDir = path.join(amplifyDir, manifest.staticAssets);
runSharedManifestChecks(manifest, amplifyDir);

const files = [];
function collect(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(file);
    else files.push(file);
  }
}
test("emits client JavaScript and CSS under the base", () => {
  collect(path.join(staticDir, base.slice(1), appDir));
  assert(
    files.some((file) => file.endsWith(".js")),
    "no client JavaScript",
  );
  assert(
    files.some((file) => file.endsWith(".css")),
    "no client CSS",
  );
  assert(
    !base || !fs.existsSync(path.join(staticDir, "robots.txt")),
    "unprefixed robots.txt was copied",
  );
});

await serve(amplifyDir, async (origin) => {
  for (const slug of ["normal", "release(1)", "file*", "[slug]"]) {
    for (const spelling of new Set([slug, encodeURIComponent(slug)])) {
      const urlPath = `${base}/cases/${spelling}`;
      await testAsync(
        `serves literal prerendered path ${urlPath}`,
        async () => {
          const response = await fetch(`${origin}${urlPath}`, {
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
          });
          assertEqual(response.status, 200, urlPath);
          const html = await response.text();
          assertEqual(
            /data-prerender-case="([^"]+)"/.exec(html)?.[1],
            slug,
            urlPath,
          );
        },
      );
    }
  }
  for (const suffix of ["release1", "fileeeee", "unrelated"]) {
    await testAsync(`rejects near-miss ${suffix}`, async () => {
      const response = await fetch(`${origin}${base}/cases/${suffix}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      assertEqual(response.status, 404, suffix);
      await response.body?.cancel();
    });
  }
  for (const file of files) {
    const urlPath =
      "/" + path.relative(staticDir, file).split(path.sep).join("/");
    await testAsync(`serves client bytes at ${urlPath}`, async () => {
      const response = await fetch(`${origin}${urlPath}`, {
        signal: AbortSignal.timeout(10_000),
        redirect: "manual",
      });
      assertEqual(response.status, 200, urlPath);
      assert(
        Buffer.from(await response.arrayBuffer()).equals(fs.readFileSync(file)),
        `${urlPath} bytes differ`,
      );
      if (urlPath.includes("/immutable/")) {
        assert(
          response.headers.get("cache-control")?.includes("immutable"),
          `${urlPath} cache policy`,
        );
      }
    });
  }
  for (const [suffix, file] of [
    ["/robots.txt", "robots.txt"],
    ["/sitemap.xml", "sitemap.xml"],
    ["/about", "about.html"],
  ]) {
    const urlPath = base + suffix;
    await testAsync(`serves static bytes at ${urlPath}`, async () => {
      const response = await fetch(`${origin}${urlPath}`, {
        signal: AbortSignal.timeout(10_000),
        redirect: "manual",
      });
      assertEqual(response.status, 200, urlPath);
      assert(
        Buffer.from(await response.arrayBuffer()).equals(
          fs.readFileSync(path.join(staticDir, base.slice(1), file)),
        ),
        `${urlPath} bytes differ`,
      );
    });
  }
  if (base)
    await testAsync("does not serve robots.txt without the base", async () => {
      const response = await fetch(`${origin}/robots.txt`, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      assertEqual(response.status, 404, "/robots.txt");
      await response.body?.cancel();
    });
  // SvelteKit's server answers env.js under the base; a miss on the app
  // directory's static route must reach it.
  await testAsync(
    `serves ${base}/${appDir}/env.js from the server`,
    async () => {
      const urlPath = `${base}/${appDir}/env.js`;
      const response = await fetch(`${origin}${urlPath}`, {
        signal: AbortSignal.timeout(10_000),
      });
      assertEqual(response.status, 200, urlPath);
      assert(
        (await response.text()).startsWith("export const env="),
        `${urlPath} must be SvelteKit's env module`,
      );
    },
  );
  await testAsync(
    `${base}/${appDir}/version.json is not immutable`,
    async () => {
      const urlPath = `${base}/${appDir}/version.json`;
      const response = await fetch(`${origin}${urlPath}`, {
        signal: AbortSignal.timeout(10_000),
      });
      assertEqual(response.status, 200, urlPath);
      assert(
        !response.headers.get("cache-control")?.includes("immutable"),
        `${urlPath} changes on every deploy`,
      );
      await response.body?.cancel();
    },
  );
});
finish("sveltekit paths.base");
