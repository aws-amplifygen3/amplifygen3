import fs from "node:fs";
import path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  test,
  testAsync,
  assert,
  assertEqual,
  serve,
  finish,
} from "./lib.mjs";
import { imageCases, checkImageUrls } from "./nuxt-image-urls.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);
runSharedManifestChecks(manifest, amplifyDir);
const custom = Boolean(process.env.TEST_CUSTOM_SCREENS);

test("declares the image optimizer and its width allowlist", () => {
  assert(manifest.routes.some((r) => r.target.kind === "imageOptimization"));
  assert(manifest.imageSettings.sizes.includes(640));
  if (custom) assert(manifest.imageSettings.sizes.includes(320));
});

await serve(amplifyDir, async (base) => {
  const response = await fetch(base, { signal: AbortSignal.timeout(10_000) });
  assertEqual(response.status, 200, "SSR status");
  const images = imageCases(await response.text());
  test("renders all four image cases", () => assertEqual(images.size, 4));
  for (const [name, expected] of [
    [
      "snap",
      [
        [640, 480],
        [1024, 768],
      ],
    ],
    [
      "portrait",
      [
        [custom ? 320 : 640, custom ? 480 : 960],
        [640, 960],
      ],
    ],
    [
      "aligned",
      [
        [640, 480],
        [1280, 960],
      ],
    ],
    [
      "width-only",
      [
        [640, null],
        [1024, null],
      ],
    ],
  ]) {
    test(`keeps the requested image box (${name})`, () => {
      checkImageUrls(images.get(name), expected);
    });
  }
  await testAsync("serves the original PNG unchanged", async () => {
    const response = await fetch(`${base}/sample.png`);
    assertEqual(response.status, 200, "original status");
    const body = Buffer.from(await response.arrayBuffer());
    assert(
      body.equals(
        fs.readFileSync(
          path.join(amplifyDir, manifest.staticAssets, "sample.png"),
        ),
      ),
      "original PNG bytes",
    );
  });
});
finish("nuxt image dimensions");
