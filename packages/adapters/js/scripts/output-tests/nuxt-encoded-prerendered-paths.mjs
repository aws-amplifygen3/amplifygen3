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

export const cases = [
  ["/plain/[tag]", "plain/[tag]/index.html"],
  ["/plain/%5Btag%5D", "plain/[tag]/index.html"],
  ["/plain/%5btag%5d", "plain/[tag]/index.html"],
  ["/plain/caf%C3%A9", "plain/café/index.html"],
  ["/plain/caf%c3%a9", "plain/café/index.html"],
  ["/config/caf%C3%A9", "config/café/index.html"],
  ["/cors/%5Btag%5D", "cors/[tag]/index.html"],
  ["/cors/%5btag%5d/", "cors/[tag]/index.html"],
  ["/cors/%5btag%5D", "cors/[tag]/index.html"],
  ["/cors/%5Btag]", "cors/[tag]/index.html"],
  ["/cors/[tag%5D", "cors/[tag]/index.html"],
  ["/cors/%5Btag%5D/_payload.json", "cors/[tag]/_payload.json"],
  ["/cors/caf%C3%A9", "cors/café/index.html"],
  ["/cors/space%20name", "cors/space name/index.html"],
  ["/cors/file*.html", "cors/file*.html"],
  ["/cors/file%2A.html", "cors/file*.html"],
  ["/cors/file%2a.html", "cors/file*.html"],
  ["/cors/plus%2Bname", "cors/plus+name/index.html"],
  ["/isr/%5Btag%5D", "isr/[tag]/index.html"],
  ["/swr/%5Btag%5D", "swr/[tag]/index.html"],
  ["/exact/[tag]", "exact/[tag]/index.html"],
  ["/exact/%5Btag%5D", "exact/[tag]/index.html"],
  ["/exact/%5btag%5d", "exact/[tag]/index.html"],
  ["/custom/%5Btag%5D", "custom/[tag]/index.html"],
];

export async function observe(origin, dir, base = "/", layout = "legacy") {
  const manifest = loadManifest(dir);
  const prefix = base === "/" ? "" : base.replace(/\/$/, "");
  const publicPrefix = layout === "based" ? prefix.slice(1) : "";
  const rows = [];
  for (const [urlPath, file] of [
    ...cases,
    ["/cors/file-extra.html", "cors/file-extra.html"],
    ["/cors/%255Btag%255D", null],
    ["/cors/%5Bother%5D", null],
  ]) {
    const requested = prefix + urlPath;
    const response = await fetch(`${origin}${requested}?x=1&x=2`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    const body = await response.text();
    const firstRoute = manifest.routes.find((route) =>
      new RegExp(route.source).test(new URL(response.url).pathname),
    );
    rows.push({
      requested,
      file,
      status: response.status,
      headers: Object.fromEntries(response.headers),
      firstRoute,
      body,
      matchesFile: file
        ? body ===
          fs.readFileSync(
            path.join(dir, manifest.staticAssets, publicPrefix, file),
            "utf8",
          )
        : undefined,
    });
  }
  // Nitro cannot prerender this configured URI, but its recoverable error
  // must not crash extraction or make the SSR fallback unreachable.
  for (const spelling of ["/blog/100%-real", "/blog/100%25-real"]) {
    const requested = prefix + spelling;
    const response = await fetch(`${origin}${requested}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    rows.push({
      malformed: true,
      requested,
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
      firstRoute: manifest.routes.find((route) =>
        new RegExp(route.source).test(requested),
      ),
    });
  }
  const head = await fetch(`${origin}${prefix}/cors/%5Btag%5D`, {
    method: "HEAD",
    signal: AbortSignal.timeout(10000),
  });
  rows.push({
    requested: prefix + "/cors/%5Btag%5D",
    method: "HEAD",
    status: head.status,
    headers: Object.fromEntries(head.headers),
    body: await head.text(),
  });
  return rows;
}

export function verify(rows) {
  for (const row of rows) {
    test(`${row.method || "GET"} ${row.requested} keeps its file and policy`, () => {
      assertEqual(row.status, 200, "status");
      if (row.method === "HEAD") {
        assertEqual(row.body, "", "HEAD body");
        return;
      }
      if (row.malformed) {
        assert(row.body.includes('id="encoded-fixture"'), "SSR fallback body");
        assertEqual(
          row.firstRoute?.target.kind,
          row.requested.includes("%25") ? "rewrite" : "static",
          "configured percent route still matches",
        );
        return;
      }
      if (!row.file) {
        assertEqual(
          row.firstRoute?.target.kind,
          "compute",
          "unrelated URL keeps compute",
        );
        assertEqual(
          row.headers["cache-control"],
          undefined,
          "no prerender cache on unrelated URL",
        );
        return;
      }
      assert(row.matchesFile, "exact emitted file bytes");
      const neighbour = row.file === "cors/file-extra.html";
      if (neighbour) {
        assertEqual(row.headers["cache-control"], undefined, "neighbour cache");
        return;
      }
      assert(
        ["static", "rewrite"].includes(row.firstRoute?.target.kind),
        "static-first route",
      );
      if (row.requested.includes("/isr/"))
        assert(
          row.headers["cache-control"]?.includes("s-maxage=60"),
          "ISR cache",
        );
      else if (row.requested.includes("/swr/"))
        assert(
          row.headers["cache-control"]?.includes("s-maxage=30"),
          "SWR cache",
        );
      else if (row.requested.includes("/custom/"))
        assertEqual(
          row.headers["cache-control"],
          "private, max-age=5",
          "explicit cache",
        );
      else
        assertEqual(
          row.headers["cache-control"],
          "public, max-age=3600",
          "prerender cache",
        );
      if (
        row.requested.includes("/cors/") ||
        row.requested.includes("/custom/")
      )
        assertEqual(row.headers["access-control-allow-origin"], "*", "CORS");
      if (row.requested.includes("/exact/"))
        assertEqual(row.headers["x-spelling"], "raw", "decoded path's rule");
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = resolveAmplifyDir();
  runSharedManifestChecks(loadManifest(dir), dir);
  await serve(dir, async (origin) => {
    const rows = await observe(
      origin,
      dir,
      process.env.TEST_BASE || "/",
      process.env.TEST_PUBLIC_LAYOUT || "legacy",
    );
    console.log(
      JSON.stringify(
        rows.map(({ body, ...row }) => row),
        null,
        2,
      ),
    );
    verify(rows);
  });
  finish("Nuxt encoded prerendered paths");
}
