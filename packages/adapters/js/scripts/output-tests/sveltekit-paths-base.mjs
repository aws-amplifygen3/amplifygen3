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
const base = process.env.TEST_BASE || "/app";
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
  collect(path.join(staticDir, base.slice(1), "_app"));
  assert(
    files.some((file) => file.endsWith(".js")),
    "no client JavaScript",
  );
  assert(
    files.some((file) => file.endsWith(".css")),
    "no client CSS",
  );
  assert(
    !fs.existsSync(path.join(staticDir, "robots.txt")),
    "unprefixed robots.txt was copied",
  );
});

await serve(amplifyDir, async (origin) => {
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
  await testAsync("does not serve robots.txt without the base", async () => {
    const response = await fetch(`${origin}/robots.txt`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    assertEqual(response.status, 404, "/robots.txt");
    await response.body?.cancel();
  });
});
finish("sveltekit paths.base");
