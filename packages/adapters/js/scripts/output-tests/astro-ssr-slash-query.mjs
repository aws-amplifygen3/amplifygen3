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

export const query =
  "?q=hello%20world&tag=a&tag=b&empty=&plus=a+b&return=%2Fcart%3Fx%3D1";
const submitted = '{"submitted":"yes","tags":["a","b"]}';
const htmlText = (text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

export async function observe(origin, manifest, mode, base) {
  const prefix = base === "/" ? "" : base.replace(/\/$/, "");
  const canonical = mode === "always" ? "/search/" : "/search";
  const rows = [];
  const requests = ["/search", "/search/"].flatMap((spelling) =>
    ["GET", "HEAD", "POST"].map((method) => ({ spelling, method, query })),
  );
  requests.push({
    spelling: mode === "never" ? "/search/" : "/search",
    method: "GET",
    query: "",
  });
  for (const request of requests) {
    const requested = prefix + request.spelling + request.query;
    const options = {
      method: request.method,
      // Older Astro releases apply their form CSRF check to HEAD too.
      headers: {
        origin,
        ...(request.method !== "GET"
          ? { "content-type": "application/json" }
          : {}),
      },
      ...(request.method === "POST" ? { body: submitted } : {}),
      signal: AbortSignal.timeout(10000),
    };
    const response = await fetch(origin + requested, {
      ...options,
      redirect: "manual",
    });
    const body = await response.text();
    const followed = await fetch(origin + requested, {
      ...options,
      signal: AbortSignal.timeout(10000),
    });
    rows.push({
      kind: "ssr",
      ...request,
      requested,
      expected: prefix + (mode === "ignore" ? request.spelling : canonical),
      needsRedirect: mode !== "ignore" && request.spelling !== canonical,
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body,
      followedStatus: followed.status,
      followedUrl: followed.url.slice(origin.length),
      followedHeaders: Object.fromEntries(followed.headers),
      followedBody: await followed.text(),
      firstRoute: manifest?.routes.find((route) =>
        new RegExp(route.source).test(prefix + request.spelling),
      ),
    });
  }
  const staticCanonical = mode === "always" ? "/static/" : "/static";
  const staticAlternate = mode === "always" ? "/static" : "/static/";
  // Astro 5 and 6+ expose different slash spellings for configured redirects.
  const explicit = manifest
    ? ["/legacy", "/legacy/"].find((spelling) =>
        manifest.routes.some(
          (route) =>
            route.target.kind === "redirect" &&
            route.target.statusCode === 302 &&
            new RegExp(route.source).test(prefix + spelling),
        ),
      )
    : mode === "always"
      ? "/legacy/"
      : "/legacy";
  assert(explicit, "configured 302 route exists");
  // Early Astro 5 requires a slash on dotted endpoints with `always`.
  const endpoint =
    mode === "always" && process.env.TEST_EARLY_ASTRO === "true"
      ? "/api.json/"
      : "/api.json";
  for (const [kind, spelling] of [
    ["static", staticCanonical],
    ["static-alternate", staticAlternate],
    ["endpoint", endpoint + query],
    ["explicit", explicit],
    ["public", "/control.txt"],
    ...(prefix ? [["outside", "/../outside-base/search"]] : []),
  ]) {
    const requested = prefix + spelling;
    const response = await fetch(origin + requested, {
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    rows.push({
      kind,
      requested,
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
      expected: prefix + staticCanonical,
    });
  }
  return rows;
}

export function verify(rows, mode, legacy = false, middlewareMode = "classic") {
  for (const row of rows) {
    test(`${row.method || "GET"} ${row.requested} (${row.kind})`, () => {
      if (row.kind === "ssr") {
        const edge = middlewareMode === "edge";
        const hostingRedirect = (legacy || edge) && row.needsRedirect;
        const finalQuery = hostingRedirect ? "" : row.query;
        assertEqual(
          row.firstRoute?.target.kind,
          hostingRedirect ? "redirect" : "compute",
          "SSR target",
        );
        assertEqual(
          row.status,
          row.needsRedirect
            ? hostingRedirect || row.method !== "GET"
              ? 308
              : 301
            : 200,
          "framework status",
        );
        if (row.needsRedirect)
          assertEqual(
            row.headers.location,
            row.expected + finalQuery,
            "Location matches runtime capability",
          );
        const requestedPath = row.requested.split("?")[0];
        assertEqual(
          row.headers["x-query-middleware-path"],
          row.needsRedirect && !edge
            ? undefined
            : encodeURIComponent(requestedPath),
          "edge middleware precedes routing; classic follows normalization",
        );
        assertEqual(
          row.headers["x-query-render-path"],
          row.needsRedirect ? undefined : encodeURIComponent(requestedPath),
          "alternate spelling does not render before the redirect",
        );
        assertEqual(
          row.followedHeaders["x-query-middleware-path"],
          encodeURIComponent(row.expected),
          "followed middleware path",
        );
        assertEqual(
          row.followedHeaders["x-query-render-path"],
          encodeURIComponent(row.expected),
          "followed render path",
        );
        assertEqual(row.followedStatus, 200, "followed status");
        assertEqual(row.followedUrl, row.expected + finalQuery, "final URL");
        assertEqual(
          row.followedHeaders["x-query-fixture"],
          "middleware",
          "middleware response header",
        );
        if (row.method === "HEAD") {
          assertEqual(row.body, "", "HEAD redirect body");
          assertEqual(row.followedBody, "", "HEAD final body");
        } else {
          assert(
            row.followedBody.includes(htmlText(finalQuery || "MISSING")),
            "SSR receives query",
          );
          assert(
            row.followedBody.includes(`id="method">${row.method}`),
            "method retained",
          );
          if (row.method === "POST")
            assert(row.followedBody.includes(htmlText(submitted)), "POST body");
        }
      } else if (row.kind === "static-alternate" && mode !== "ignore") {
        assertEqual(row.status, 308, "static slash status unchanged");
        assertEqual(row.headers.location, row.expected, "static Location");
      } else if (row.kind === "explicit") {
        assertEqual(row.status, 302, "configured redirect status unchanged");
      } else if (row.kind === "outside") {
        assertEqual(row.status, 404, "outside-base status");
      } else {
        assertEqual(row.status, 200, "control status");
        if (row.kind === "endpoint") {
          assertEqual(JSON.parse(row.body).query, query, "endpoint query");
        } else if (row.kind === "public") {
          assertEqual(row.body.trim(), "public-control", "public file");
        } else {
          assert(row.body.includes("static-control"), "static page");
        }
      }
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = resolveAmplifyDir();
  const manifest = loadManifest(dir);
  const mode = process.env.TEST_SLASH || "always";
  runSharedManifestChecks(manifest, dir);
  await serve(dir, async (origin) => {
    const rows = await observe(
      origin,
      manifest,
      mode,
      process.env.TEST_BASE || "/",
    );
    console.log(JSON.stringify(rows, null, 2));
    verify(
      rows,
      mode,
      process.env.TEST_LEGACY_REDIRECT === "true",
      process.env.TEST_MIDDLEWARE_MODE || "classic",
    );
  });
  finish("Astro SSR slash query");
}
