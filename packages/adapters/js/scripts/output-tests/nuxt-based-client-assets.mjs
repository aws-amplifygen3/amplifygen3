import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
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

const immutable = "public, max-age=31536000, immutable";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function filesIn(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesIn(file) : [file];
  });
}

// `unbased` measures the previous output layout without changing its manifest.
export async function observe(origin, dir, base, layout = "based") {
  const manifest = loadManifest(dir);
  const prefix = base === "/" ? "" : base.replace(/\/$/, "");
  const staticDir = path.join(dir, manifest.staticAssets);
  const publicDir = path.join(
    staticDir,
    layout === "based" ? prefix.slice(1) : "",
  );
  const rows = [];
  const files = filesIn(path.join(publicDir, "_nuxt")).filter((file) =>
    /\.(js|css|json)$/.test(file),
  );
  const firstRoute = (requested) =>
    manifest.routes.find((route) => new RegExp(route.source).test(requested));
  async function request(kind, requested, file, method = "GET", round = 1) {
    const response = await fetch(`${origin}${requested}`, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const expected = file ? fs.readFileSync(file) : undefined;
    const row = {
      kind,
      requested,
      method,
      round,
      status: response.status,
      headers: Object.fromEntries(response.headers),
      size: bytes.length,
      sha256: hash(bytes),
      expectedSha256: expected ? hash(expected) : undefined,
      matchesFile: expected ? bytes.equals(expected) : undefined,
      firstRoute: firstRoute(requested.split("?")[0]),
    };
    rows.push(row);
    return bytes.toString("utf8");
  }
  const html = await request(
    "page",
    `${prefix}/`,
    path.join(publicDir, "index.html"),
  );
  const entries = [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)]
    .map((match) => new URL(match[1], `${origin}${prefix}/`))
    .filter((url) => url.pathname.startsWith(`${prefix}/_nuxt/`));
  const requestedFiles = [];
  for (const file of files) {
    const relative = path.relative(publicDir, file).split(path.sep).join("/");
    const requested = `${prefix}/${relative}`;
    requestedFiles.push(requested);
    for (const round of [1, 2])
      await request("asset", `${requested}?x=1&x=2`, file, "GET", round);
    await request("asset", `${requested}?x=1&x=2`, undefined, "HEAD");
  }
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => {
      const file = files[i % files.length];
      return request(
        "concurrent",
        `${requestedFiles[i % files.length]}?concurrent=1`,
        file,
      );
    }),
  );
  for (const [kind, relative] of [
    ["page", "prerendered/index.html"],
    ["payload", "_payload.json"],
    ["payload", "prerendered/_payload.json"],
    ["public", "control.txt"],
  ]) {
    const requested =
      kind === "page" ? `${prefix}/prerendered/` : `${prefix}/${relative}`;
    await request(kind, requested, path.join(publicDir, relative));
  }
  const hasSSR = Object.keys(manifest.compute ?? {}).length > 0;
  const imageSources = [];
  for (const id of hasSSR ? ["base-image", "already-based-image"] : []) {
    const tag = [...html.matchAll(/<img\b[^>]*>/g)]
      .map((match) => match[0])
      .find((value) => value.includes(`id="${id}"`));
    assert(tag, `image ${id} rendered`);
    const srcset = tag.match(/\bsrcset="([^"]+)"/)?.[1];
    assert(srcset, `image ${id} has a srcset`);
    for (const candidate of srcset.replaceAll("&amp;", "&").split(",")) {
      const url = new URL(candidate.trim().split(/\s+/)[0], origin);
      imageSources.push({
        id,
        endpoint: url.pathname,
        source: url.searchParams.get("url"),
        widthAllowed: manifest.imageSettings.sizes.includes(
          Number(url.searchParams.get("w")),
        ),
      });
      await request(
        "image",
        url.pathname + url.search,
        path.join(publicDir, "sample.png"),
      );
    }
  }
  await request("missing", `${prefix}/_nuxt/not-emitted.js`);
  if (prefix) {
    await request("outside", requestedFiles[0].slice(prefix.length));
    await request("outside", "/control.txt");
  }
  if (hasSSR) {
    const body = await request("ssr", `${prefix}/ssr-only`);
    rows.at(-1).rendersFixture = body.includes('id="counter"');
  }
  return {
    rows,
    imageSources,
    hasSSR,
    prefix,
    layout,
    entryPaths: entries.map((url) => url.pathname),
    localEntries: entries.every((url) => url.origin === origin),
    requestedFiles,
    extensions: [...new Set(files.map((file) => path.extname(file)))],
    basedOutputExists: fs.existsSync(
      path.join(staticDir, prefix.slice(1), "_nuxt"),
    ),
    unbasedOutputExists: fs.existsSync(path.join(staticDir, "_nuxt")),
  };
}

export function verify(result, command) {
  test("public output matches the application base", () => {
    assert(result.basedOutputExists, "base-prefixed assets emitted");
    if (result.prefix)
      assert(!result.unbasedOutputExists, "no duplicate unbased assets");
    assert(result.extensions.includes(".js"), "JavaScript emitted");
    assert(result.extensions.includes(".css"), "CSS emitted");
    assert(result.entryPaths.length > 0, "HTML references a client entry");
    assert(result.localEntries, "local client entry");
    assert(
      result.entryPaths.every((entry) => result.requestedFiles.includes(entry)),
      "actual HTML entry fetched",
    );
    assertEqual(
      result.hasSSR,
      command !== "generate",
      "compute only for build",
    );
  });
  test("local image originals match the public base", () => {
    assertEqual(
      result.imageSources.length,
      result.hasSSR ? 4 : 0,
      "optimized images in SSR builds",
    );
    for (const image of result.imageSources) {
      assertEqual(
        image.source,
        `${result.prefix}/sample.png`,
        "source under app base",
      );
      assertEqual(
        image.endpoint,
        process.env.TEST_IMAGE_ENDPOINT || `${result.prefix}/_ipx`,
        "optimizer endpoint",
      );
      assert(image.widthAllowed, "generated width in manifest allowlist");
    }
  });
  for (const row of result.rows) {
    test(`${row.method} ${row.requested} (${row.kind}, round ${row.round})`, () => {
      if (row.kind === "missing" || row.kind === "outside") {
        assertEqual(row.status, 404, "missing/outside status");
        return;
      }
      assertEqual(row.status, 200, "status");
      if (row.kind === "ssr") {
        assert(row.rendersFixture, "non-prerendered SSR response");
        return;
      }
      if (row.method === "HEAD") assertEqual(row.size, 0, "HEAD body");
      else assert(row.matchesFile, "own emitted file bytes");
      if (row.kind === "image") {
        assert(
          (row.headers["content-type"] || "").includes("image/png"),
          "PNG MIME, not fallback HTML",
        );
      }
      if (row.kind === "asset" || row.kind === "concurrent") {
        assertEqual(
          row.firstRoute?.target.kind,
          "static",
          "static asset target",
        );
        assertEqual(row.headers["cache-control"], immutable, "immutable cache");
        const mime = row.headers["content-type"] || "";
        const pathname = row.requested.split("?")[0];
        if (pathname.endsWith(".js"))
          assert(/javascript/.test(mime), "JS MIME");
        if (pathname.endsWith(".css"))
          assert(mime.includes("text/css"), "CSS MIME");
        if (pathname.endsWith(".json"))
          assert(mime.includes("application/json"), "JSON MIME");
      }
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = resolveAmplifyDir();
  runSharedManifestChecks(loadManifest(dir), dir, {
    requireCompute: process.env.TEST_BUILD_COMMAND !== "generate",
  });
  await serve(dir, async (origin) => {
    const result = await observe(origin, dir, process.env.TEST_BASE || "/app/");
    console.log(JSON.stringify(result, null, 2));
    verify(result, process.env.TEST_BUILD_COMMAND || "build");
  });
  finish("Nuxt based public output");
}
