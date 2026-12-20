// Reads only the fixture's emitted HTML; no framework runtime is imported.
import { assert, assertEqual } from "./lib.mjs";

export function imageCases(html) {
  const cases = new Map();
  for (const [tag] of html.matchAll(/<img\b[^>]*>/g)) {
    const attrs = Object.fromEntries(
      [...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map((match) => [
        match[1],
        match[2].replaceAll("&amp;", "&"),
      ]),
    );
    if (attrs["data-case"]) cases.set(attrs["data-case"], attrs);
  }
  return cases;
}

export function checkImageUrls(image, expected) {
  assert(image, "fixture image is missing");
  const variants = new Map(
    image.srcset.split(",").map((entry) => {
      const [url, density] = entry.trim().split(/\s+/);
      return [density, url];
    }),
  );
  assertEqual(variants.size, 2, "density count");
  assertEqual(image.src, variants.get("1x"), "src and 1x agree");
  for (const [index, density] of ["1x", "2x"].entries()) {
    const url = new URL(variants.get(density), "http://localhost");
    assertEqual(url.pathname, "/_ipx", "optimizer endpoint");
    assertEqual(url.searchParams.get("url"), "/sample.png", "source image");
    assertEqual(url.searchParams.get("format"), "png", "output format");
    assertEqual(
      url.searchParams.get("w"),
      String(expected[index][0]),
      `${density} width`,
    );
    assertEqual(
      url.searchParams.get("h"),
      expected[index][1] === null ? null : String(expected[index][1]),
      `${density} height`,
    );
  }
}
