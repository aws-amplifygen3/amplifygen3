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

export async function observe(origin, dir) {
  const manifest = loadManifest(dir);
  const response = await fetch(origin + "/");
  assertEqual(response.status, 200, "fixture page");
  const html = await response.text();
  const images = [];
  for (const tag of html.matchAll(/<img\b[^>]*>/g)) {
    const attrs = Object.fromEntries(
      [...tag[0].matchAll(/([\w:-]+)="([^"]*)"/g)].map((match) => [
        match[1],
        match[2].replaceAll("&amp;", "&"),
      ]),
    );
    assert(attrs.src && attrs.srcset, "image src and srcset");
    const urls = [
      ...new Set([
        attrs.src,
        ...attrs.srcset
          .split(",")
          .map((candidate) => candidate.trim().split(/\s+/)[0]),
      ]),
    ];
    for (const source of urls) {
      const url = new URL(source, origin);
      const image = await fetch(url);
      const bytes = Buffer.from(await image.arrayBuffer());
      images.push({
        id: attrs.id,
        url: url.pathname + url.search,
        width: Number(url.searchParams.get("w")),
        status: image.status,
        mime: image.headers.get("content-type"),
        matchesOriginal: bytes.equals(
          fs.readFileSync(path.join(dir, manifest.staticAssets, "sample.png")),
        ),
      });
    }
  }
  return { sizes: manifest.imageSettings?.sizes, images };
}

export function verify(result) {
  test("fixture exercises all three image variants", () => {
    assertEqual(
      new Set(result.images.map((image) => image.id)).size,
      3,
      "density, override and responsive images",
    );
    assert(
      result.images.some(
        (image) => image.id === "density-image" && image.width === 1280,
      ),
      "2x width retained",
    );
  });
  for (const image of result.images) {
    test(`${image.id}: ${image.url}`, () => {
      assert(
        result.sizes.includes(image.width),
        "generated width in manifest allowlist",
      );
      assertEqual(image.status, 200, "image status");
      assert((image.mime || "").includes("image/png"), "PNG MIME");
      assert(image.matchesOriginal, "emulator serves the original PNG bytes");
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = resolveAmplifyDir();
  runSharedManifestChecks(loadManifest(dir), dir);
  await serve(dir, async (origin) => {
    const result = await observe(origin, dir);
    console.log(JSON.stringify(result, null, 2));
    verify(result);
  });
  finish("Nuxt image screen widths");
}
