import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  serve,
  test,
  testAsync,
  assert,
  assertEqual,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);
const base = process.env.TEST_BASE || "";
runSharedManifestChecks(manifest, amplifyDir);
const redirects = [
  ["/old", 308, `${base}/new?from=old&tag=a&tag=b#section`],
  ["/legacy/normal", 307, `${base}/new`],
  ["/legacy/space%20name", 307, `${base}/new`],
  ["/legacy/release(1)", 307, `${base}/new`],
];
const first = (url) =>
  manifest.routes.find((r) => new RegExp(r.source).test(url));
for (const [suffix, statusCode, targetUri] of redirects) {
  test(`emits exact redirect for ${suffix}`, () => {
    const target = first(base + suffix)?.target;
    assertEqual(target?.kind, "redirect", suffix);
    assertEqual(target.statusCode, statusCode, suffix);
    assertEqual(target.targetUri, targetUri, suffix);
  });
}
test("keeps the auth gate and unlisted paths on compute", () => {
  for (const suffix of ["/account", "/legacy/unlisted", "/older"]) {
    assertEqual(first(base + suffix)?.target.kind, "compute", suffix);
  }
});
test("does not publish public or auth redirect HTML stubs", () => {
  for (const file of ["old.html", "account.html", "legacy/normal.html"]) {
    assert(
      !fs.existsSync(
        path.join(amplifyDir, manifest.staticAssets, base.slice(1), file),
      ),
      file,
    );
  }
});

await serve(amplifyDir, async (origin) => {
  const request = async (suffix, method, headers) =>
    fetch(origin + base + suffix, {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  for (const method of ["GET", "HEAD"]) {
    for (const [suffix, status, location] of redirects) {
      await testAsync(
        `${method} ${base}${suffix} preserves redirect`,
        async () => {
          const response = await request(suffix, method);
          assertEqual(response.status, status, suffix);
          assertEqual(response.headers.get("location"), location, suffix);
          const body = await response.text();
          if (method === "HEAD") assertEqual(body, "", suffix);
        },
      );
    }
    for (const authenticated of [false, true, false]) {
      await testAsync(
        `${method} auth gate with session=${authenticated}`,
        async () => {
          const response = await request(
            "/account",
            method,
            authenticated ? { cookie: "fixture-session=yes" } : {},
          );
          assertEqual(response.status, authenticated ? 200 : 303, "account");
          const body = await response.text();
          if (authenticated) {
            assert(
              response.headers.get("cache-control")?.includes("no-store"),
              "private response must not be cached",
            );
            if (method === "GET")
              assert(body.includes('id="private"'), "missing private page");
          } else {
            assertEqual(
              response.headers.get("location"),
              `${base}/login`,
              "gate location",
            );
            assert(
              !body.includes("Authenticated content"),
              "private body leaked",
            );
          }
          if (method === "HEAD") assertEqual(body, "", "HEAD body");
        },
      );
    }
    for (const suffix of [
      "/old.html",
      "/account.html",
      "/legacy/unlisted",
      "/older",
    ]) {
      await testAsync(`${method} ${suffix} stays unavailable`, async () => {
        const response = await request(suffix, method);
        assertEqual(response.status, 404, suffix);
        await response.body?.cancel();
      });
    }
    await testAsync(`${method} runtime redirect stays dynamic`, async () => {
      const response = await request("/runtime", method);
      assertEqual(response.status, 302, "runtime");
      assertEqual(
        response.headers.get("location"),
        `${base}/new`,
        "runtime location",
      );
      await response.body?.cancel();
    });
    for (const suffix of ["/new", "/static"]) {
      await testAsync(`${method} ${suffix} remains available`, async () => {
        const response = await request(suffix, method);
        assertEqual(response.status, 200, suffix);
        await response.body?.cancel();
      });
    }
  }
});
finish("sveltekit-prerendered-redirects");
