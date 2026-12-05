// Checks the root-base header-inheritance fixture served by the hosting emulator.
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
const expectedHeaders = {
  "x-parent": "parent",
  "x-child": "child",
  "x-shared": "child",
};

await serve(amplifyDir, async (origin) => {
  for (const page of ["/catalog/special", "/reverse/special"]) {
    const html = fs.readFileSync(
      path.join(amplifyDir, manifest.staticAssets, page, "index.html"),
      "utf8",
    );
    for (const suffix of ["", "/"]) {
      const urlPath = page + suffix;
      await testAsync(
        `inherits and overrides headers on static ${urlPath}`,
        async () => {
          const route = manifest.routes.find((r) =>
            new RegExp(r.source).test(urlPath),
          );
          assertEqual(route?.target.kind, "static", `${urlPath} first route`);
          for (const [name, value] of Object.entries(expectedHeaders)) {
            assertEqual(
              route?.headers?.[name],
              value,
              `${urlPath} route ${name}`,
            );
          }
          const response = await fetch(`${origin}${urlPath}`, {
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
          });
          assertEqual(response.status, 200, urlPath);
          for (const [name, value] of Object.entries(expectedHeaders)) {
            assertEqual(
              response.headers.get(name),
              value,
              `${urlPath} HTTP ${name}`,
            );
          }
          assertEqual(
            await response.text(),
            html,
            `${urlPath} prerendered bytes`,
          );
        },
      );
    }
  }
});
finish("nuxt header inheritance");
