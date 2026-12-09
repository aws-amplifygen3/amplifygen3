import fs from "node:fs";
import path from "node:path";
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

const dir = resolveAmplifyDir();
const manifest = loadManifest(dir);
const base = process.env.TEST_BASE || "/app/";
const prefix = base === "/" ? "" : base.replace(/\/$/, "");
const immutable = "public, max-age=31536000, immutable";
runSharedManifestChecks(manifest, dir);

function filesIn(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesIn(file) : [file];
  });
}

await serve(dir, async (origin) => {
  const page = await fetch(`${origin}${prefix}/`, {
    signal: AbortSignal.timeout(10000),
  });
  const html = await page.text();
  const entries = [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)]
    .map((match) => new URL(match[1], page.url))
    .filter((url) => url.pathname.startsWith(`${prefix}/_nuxt/`));
  test("HTML references a client entry inside the base", () => {
    assertEqual(page.status, 200, "HTML status");
    assert(html.includes('id="counter"'), "rendered fixture");
    assert(entries.length > 0, "module entry emitted");
    assert(
      entries.every((url) => url.origin === origin),
      "local client entry",
    );
  });

  const staticDir = path.join(dir, manifest.staticAssets);
  const files = filesIn(path.join(staticDir, "_nuxt")).filter((file) =>
    /\.(js|css|json)$/.test(file),
  );
  test("fixture emits JavaScript and CSS", () => {
    assert(
      files.some((file) => file.endsWith(".js")),
      "JavaScript",
    );
    assert(
      files.some((file) => file.endsWith(".css")),
      "CSS",
    );
  });

  const checked = new Set();
  for (const file of files) {
    const relative = path.relative(staticDir, file).split(path.sep).join("/");
    const requested = `${prefix}/${relative}`;
    const response = await fetch(`${origin}${requested}?x=1&x=2`, {
      signal: AbortSignal.timeout(10000),
    });
    const body = Buffer.from(await response.arrayBuffer());
    const route = manifest.routes.find((route) =>
      new RegExp(route.source).test(requested),
    );
    checked.add(requested);
    test(`${requested} serves its own immutable file`, () => {
      assertEqual(response.status, 200, "asset status");
      assert(body.equals(fs.readFileSync(file)), "emitted file bytes");
      assertEqual(response.headers.get("cache-control"), immutable, "cache");
      assertEqual(route?.target.kind, prefix ? "rewrite" : "static", "target");
      const mime = response.headers.get("content-type") || "";
      if (file.endsWith(".js")) assert(/javascript/.test(mime), "JS MIME");
      if (file.endsWith(".css")) assert(mime.includes("text/css"), "CSS MIME");
      if (file.endsWith(".json"))
        assert(mime.includes("application/json"), "JSON MIME");
    });
  }
  test("the actual HTML entry was fetched", () => {
    assert(
      entries.every((url) => checked.has(url.pathname)),
      "entry coverage",
    );
  });

  if (entries.length) {
    const head = await fetch(entries[0], {
      method: "HEAD",
      signal: AbortSignal.timeout(10000),
    });
    const body = await head.text();
    test("HEAD preserves immutable caching without a body", () => {
      assertEqual(head.status, 200, "HEAD status");
      assertEqual(body, "", "HEAD body");
      assertEqual(head.headers.get("cache-control"), immutable, "HEAD cache");
    });
  }
  const missing = await fetch(`${origin}${prefix}/_nuxt/not-emitted.js`, {
    signal: AbortSignal.timeout(10000),
  });
  await missing.arrayBuffer();
  test("missing client assets remain 404", () => {
    assertEqual(missing.status, 404, "missing asset");
  });
  if (prefix && entries.length) {
    const unbased = entries[0].pathname.slice(prefix.length);
    const outside = await fetch(`${origin}${unbased}`, {
      signal: AbortSignal.timeout(10000),
    });
    await outside.arrayBuffer();
    test("unbased client URLs stay outside the application", () => {
      assertEqual(outside.status, 404, "outside base");
    });
  }
});

finish("Nuxt based client assets");
