// Validates the `.amplify` bundle emitted by a Vite integration fixture.
// Run by the vite-integration workflow after the fixture build.
//
//   node scripts/output-tests/vite.mjs [amplifyDir]
//
// TEST_EXPECT selects the fixture's expectations: "spa" (default), "mpa",
// "base" (spa under base /sub/), or "fullstack" (spa plus a declared server).
// The first three are static-only: no compute, and misses 404 at the platform
// rather than through fallbacks. "fullstack" adds one compute fronted by its
// declared prefixes ahead of the static plan.

import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  findRoute,
  serve,
  test,
  testAsync,
  assert,
  assertEqual,
  finish,
} from "./lib.mjs";

const expect = process.env.TEST_EXPECT || "spa";
const prefix = expect === "base" ? "/sub" : "";
const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`vite .amplify output (${expect}) — ${amplifyDir}`);

if (expect === "fullstack") {
  test("declares the api compute with its entrypoint on disk", () => {
    const compute = manifest.compute.api;
    assert(compute, "manifest.compute.api missing");
    assert(
      fs.existsSync(
        path.join(amplifyDir, compute.directory, compute.entrypoint),
      ),
      "compute entrypoint not found on disk",
    );
  });
  test("routes the declared prefixes to compute ahead of the static plan", () => {
    assertEqual(manifest.routes[0].source, "^/api(?:/.*)?$", "first route");
    assertEqual(manifest.routes[0].target.kind, "compute", "first route kind");
    assertEqual(manifest.routes.at(-1).source, "^/.*$", "last route");
    assertEqual(
      manifest.routes.at(-1).target.kind,
      "rewrite",
      "last route kind",
    );
  });
  test("every route source compiles and rewrite targets resolve", () => {
    for (const route of manifest.routes) {
      new RegExp(route.source);
      const target = route.target;
      if (target?.kind === "rewrite" && path.extname(target.targetUri)) {
        assert(
          fs.existsSync(
            path.join(amplifyDir, manifest.staticAssets, target.targetUri),
          ),
          `rewrite target missing: ${target.targetUri}`,
        );
      }
    }
  });
} else {
  runSharedManifestChecks(manifest, amplifyDir, { staticOnly: true });
}

test("caches hashed assets immutably", () => {
  // spa never groups assets (misses must reach the catch-all). mpa groups the
  // hashed assets directory under one route.
  const expected =
    expect === "mpa"
      ? findRoute(manifest, (r) => r.source === "^/assets/.*$")
      : findRoute(
          manifest,
          (r) =>
            r.source.startsWith(`^${prefix}/assets/`) &&
            r.target?.cacheControl?.includes("immutable"),
        );
  assert(expected, "no immutable assets route emitted");
  assert(
    expected.target.cacheControl?.includes("immutable"),
    "assets route must be immutable",
  );
});

test("routes the root to index.html", () => {
  const root = findRoute(manifest, (r) => r.source === `^${prefix}/$`);
  assert(root, "no root route emitted");
  assertEqual(root.target.kind, "rewrite", "root target kind");
  assertEqual(root.target.targetUri, `${prefix}/index.html`, "root target");
});

if (expect === "mpa") {
  test("emits no catch-all for appType mpa", () => {
    assert(
      !findRoute(manifest, (r) => r.source === "^/.*$"),
      "mpa manifest must not contain a catch-all",
    );
  });
  test("emits clean URLs for extra pages", () => {
    assert(
      findRoute(manifest, (r) => r.source === "^/about$"),
      "no /about route",
    );
    assert(
      findRoute(manifest, (r) => r.source === "^/docs/$"),
      "no /docs/ route",
    );
  });
} else {
  test("ends with the spa catch-all", () => {
    const last = manifest.routes.at(-1);
    const catchAllSource = `^${prefix}/.*$`;
    const expected =
      expect === "base"
        ? manifest.routes.find((r) => r.source === catchAllSource)
        : last;
    assert(expected, "no catch-all route");
    assertEqual(expected.target.kind, "rewrite", "catch-all kind");
    assertEqual(
      expected.target.targetUri,
      `${prefix}/index.html`,
      "catch-all target",
    );
  });
}

if (expect === "base") {
  test("redirects the bare root to the base", () => {
    const root = findRoute(manifest, (r) => r.source === "^/$");
    assert(root, "no bare-root route");
    assertEqual(root.target.kind, "redirect", "bare-root kind");
    assertEqual(root.target.targetUri, "/sub/", "bare-root target");
  });
  test("redirects /index.html to the base, as vite preview does", () => {
    const route = findRoute(manifest, (r) => r.source === "^/index\\.html$");
    assert(route, "no /index.html route");
    assertEqual(route.target.kind, "redirect", "/index.html kind");
    assertEqual(route.target.targetUri, "/sub/", "/index.html target");
  });
  test("places files under the base directory", () => {
    assert(
      fs.existsSync(
        path.join(amplifyDir, manifest.staticAssets, "sub", "index.html"),
      ),
      "index.html must sit under static/sub/",
    );
  });
}

await serve(amplifyDir, async (origin) => {
  await testAsync("serves the home page", async () => {
    const res = await fetch(`${origin}${prefix}/`);
    assertEqual(res.status, 200, "home status");
    assert((await res.text()).length > 0, "home body");
  });

  if (expect === "mpa") {
    await testAsync("clean URL serves the page, miss is a 404", async () => {
      assertEqual(
        (await fetch(`${origin}/about`)).status,
        200,
        "/about status",
      );
      assertEqual(
        (await fetch(`${origin}/missing`)).status,
        404,
        "/missing status",
      );
    });
  } else {
    await testAsync("deep links fall back to index.html with 200", async () => {
      const res = await fetch(`${origin}${prefix}/client/route`);
      assertEqual(res.status, 200, "deep link status");
    });
    await testAsync(
      "non-html misses 404, as vite preview answers them",
      async () => {
        const jsonMiss = await fetch(`${origin}${prefix}/client/route`, {
          headers: { accept: "application/json" },
        });
        assertEqual(jsonMiss.status, 404, "json-accept miss status");
        const favicon = await fetch(`${origin}${prefix}/favicon.ico`);
        assertEqual(favicon.status, 404, "missing favicon status");
      },
    );
  }

  if (expect === "base") {
    await testAsync("bare root redirects to the base", async () => {
      const res = await fetch(`${origin}/`, { redirect: "manual" });
      assertEqual(res.status, 302, "bare-root status");
      assertEqual(res.headers.get("location"), "/sub/", "bare-root location");
    });
  }

  if (expect === "fullstack") {
    await testAsync("the declared server answers its prefixes", async () => {
      const get = await fetch(`${origin}/api/hello`);
      assertEqual(get.status, 200, "GET /api/hello status");
      assert((await get.text()).includes('"api":true'), "api body");
      const post = await fetch(`${origin}/api/hello`, { method: "POST" });
      assertEqual(post.status, 200, "POST /api/hello status");
    });
  }
});

finish("vite");
