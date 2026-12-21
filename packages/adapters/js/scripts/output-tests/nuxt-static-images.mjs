import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assert,
  assertEqual,
  test,
  finish,
  loadManifest,
  resolveAmplifyDir,
  runSharedManifestChecks,
  serve,
} from "./lib.mjs";

export async function observe(origin, dir, base = "/") {
  const manifest = loadManifest(dir);
  const response = await fetch(origin + base);
  assertEqual(response.status, 200, "generated page");
  const html = await response.text();
  const tag = [...html.matchAll(/<img\b[^>]*>/g)]
    .map((match) => match[0])
    .find((value) => value.includes('id="generated-image"'));
  assert(tag, "fixture image rendered");
  const attrs = Object.fromEntries(
    [...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map((match) => [
      match[1],
      match[2].replaceAll("&amp;", "&"),
    ]),
  );
  const originalResponse = await fetch(origin + base + "sample.png");
  assertEqual(originalResponse.status, 200, "original PNG");
  const original = Buffer.from(await originalResponse.arrayBuffer());
  const images = [];
  for (const candidate of attrs.srcset.split(",")) {
    const [source, descriptor] = candidate.trim().split(/\s+/);
    const url = new URL(source, origin);
    const image = await fetch(url);
    const bytes = Buffer.from(await image.arrayBuffer());
    const head = await fetch(url, { method: "HEAD" });
    const file = path.join(
      dir,
      manifest.staticAssets,
      decodeURIComponent(url.pathname.slice(1)),
    );
    const png = bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    images.push({
      url: url.pathname + url.search,
      density: Number(descriptor.replace("x", "")),
      status: image.status,
      mime: image.headers.get("content-type"),
      png,
      width: png ? bytes.readUInt32BE(16) : null,
      height: png ? bytes.readUInt32BE(20) : null,
      staticFileExists: fs.existsSync(file) && fs.statSync(file).isFile(),
      matchesStaticFile:
        fs.existsSync(file) &&
        fs.statSync(file).isFile() &&
        bytes.equals(fs.readFileSync(file)),
      matchesOriginal: bytes.equals(original),
      runtimeUrl: url.searchParams.has("url"),
      headStatus: head.status,
      headBytes: (await head.arrayBuffer()).byteLength,
    });
  }
  return {
    base,
    src: attrs.src,
    computeCount: Object.keys(manifest.compute ?? {}).length,
    imageOptimizationRoute: manifest.routes.some(
      (route) => route.target.kind === "imageOptimization",
    ),
    images,
  };
}

export function verify(result, isStatic = true) {
  test("expected output mode and both density variants", () => {
    assertEqual(result.computeCount, isStatic ? 0 : 1, "compute count");
    assertEqual(
      result.imageOptimizationRoute,
      !isStatic,
      "runtime optimizer only for SSR",
    );
    assertEqual(result.images.length, 2, "1x and 2x variants");
    assert(
      result.images.some((image) => image.url === result.src),
      "src is a tested image URL",
    );
    assert(
      result.images.some((image) => image.density === 1) &&
        result.images.some((image) => image.density === 2),
      "both densities",
    );
  });
  for (const image of result.images)
    test(`${image.density}x ${image.url}`, () => {
      assertEqual(image.status, 200, "GET status");
      assert(
        image.png && (image.mime || "").includes("image/png"),
        "PNG response",
      );
      assertEqual(image.headStatus, 200, "HEAD status");
      assertEqual(image.headBytes, 0, "HEAD body");
      assertEqual(image.runtimeUrl, !isStatic, "correct URL contract");
      if (isStatic) {
        assert(
          image.staticFileExists && image.matchesStaticFile,
          "own generated image bytes",
        );
        const width = Math.min(640 * image.density, 1200);
        assertEqual(image.width, width, "generated width");
        assertEqual(image.height, width * 0.75, "generated height");
      } else assert(image.matchesOriginal, "emulator passthrough original");
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = resolveAmplifyDir();
  const isStatic = process.env.TEST_STATIC !== "0";
  runSharedManifestChecks(loadManifest(dir), dir, {
    requireCompute: !isStatic,
  });
  await serve(dir, async (origin) => {
    const result = await observe(origin, dir, process.env.TEST_BASE || "/");
    console.log(JSON.stringify(result, null, 2));
    verify(result, isStatic);
  });
  finish("Nuxt static images");
}
