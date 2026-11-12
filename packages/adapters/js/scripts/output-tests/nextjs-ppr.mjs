// Validates the `.amplify` bundle of the Next.js PPR fixture
// (packages/nextjs/test/fixtures/ppr-fixture), then serves it and requests
// the partially prerendered pages. Run by the nextjs-ppr-integration workflow.
//
//   node scripts/output-tests/nextjs-ppr.mjs [amplifyDir]
//
// A partially prerendered page has a static shell and dynamic holes resumed
// per request from its postponed state. The manifest routes such a page to
// the compute; the compute must then serve it with the shell AND the resumed
// hole. A manifest check alone cannot see the request-time failure this guards
// against, so the pages are fetched through the hosting emulator.

import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  findRoute,
  test,
  testAsync,
  assert,
  serve,
  finish,
} from "./lib.mjs";
import fs from "node:fs";
import path from "node:path";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`nextjs (PPR) .amplify output — ${amplifyDir}`);
runSharedManifestChecks(manifest, amplifyDir);

test("partially prerendered pages route to the compute, not to a static file", () => {
  for (const p of ["/", "/blog/hello"]) {
    const rewrite = findRoute(
      manifest,
      (r) =>
        r.target?.kind === "rewrite" &&
        new RegExp(r.source).test(p) &&
        /\.html$/.test(r.target.targetUri ?? ""),
    );
    assert(
      !rewrite,
      `${p} is partially prerendered and must not be served as a static html rewrite (${rewrite?.target?.targetUri})`,
    );
  }
});

test("the compute carries the prerendered shells and their postponed state", () => {
  const server = path.join(amplifyDir, "compute", "default", ".next", "server");
  // Next <= 16.3 writes a page's prerender to server/app/<page>.html. From
  // 16.4, an adapter build writes it to
  // server/route-cache/app/<sha256 of the source route>/$/<page>.html and the
  // cache key carries that prefix (next/dist/server/lib/route-cache-key).
  const scopedRoots = fs.existsSync(path.join(server, "route-cache", "app"))
    ? fs
        .readdirSync(path.join(server, "route-cache", "app"))
        .map((sha) => path.join(server, "route-cache", "app", sha, "$"))
    : [];
  const locate = (key, suffix) => {
    const candidates = [
      path.join(server, "app", `${key}${suffix}`),
      ...scopedRoots.map((root) => path.join(root, `${key}${suffix}`)),
    ];
    return candidates.find((c) => fs.existsSync(c));
  };
  for (const key of ["index", "blog/hello", "blog/world"]) {
    const html = locate(key, ".html");
    const meta = locate(key, ".meta");
    assert(
      html,
      `missing ${key}.html under ${server}/app or ${server}/route-cache/app/*/$`,
    );
    assert(meta, `missing ${key}.meta next to ${html}`);
    const parsed = JSON.parse(fs.readFileSync(meta, "utf8"));
    assert(
      typeof parsed.postponed === "string",
      `${key}.meta has no postponed state; the page did not partially prerender`,
    );
  }
});

await serve(amplifyDir, async (base, log) => {
  await testAsync(
    "serves the partially prerendered home page with shell and resumed hole",
    async () => {
      const res = await fetch(`${base}/`, {
        headers: { "user-agent": "ppr-fixture-check" },
      });
      assert(res.status === 200, `GET / -> ${res.status}\n${log()}`);
      const body = await res.text();
      assert(body.includes('data-testid="shell"'), "shell markup missing");
      assert(
        body.includes("viewer: ppr-fixture-check"),
        "dynamic hole was not resumed with the request's headers",
      );
    },
  );

  await testAsync(
    "serves a prerendered blog post with its dynamic hole",
    async () => {
      const res = await fetch(`${base}/blog/hello`, {
        headers: { cookie: "session=abc" },
      });
      assert(res.status === 200, `GET /blog/hello -> ${res.status}\n${log()}`);
      const body = await res.text();
      assert(body.includes("Post: hello"), "post shell missing");
      assert(
        body.includes("session: abc"),
        "cookie-dependent hole not resumed",
      );
    },
  );

  await testAsync("renders a blog post that was not prerendered", async () => {
    const res = await fetch(`${base}/blog/not-prerendered`);
    assert(
      res.status === 200,
      `GET /blog/not-prerendered -> ${res.status}\n${log()}`,
    );
    assert(
      (await res.text()).includes("Post: not-prerendered"),
      "dynamic post body missing",
    );
  });

  await testAsync("serves the RSC payload of a prerendered page", async () => {
    const res = await fetch(`${base}/blog/world`, { headers: { RSC: "1" } });
    assert(res.status === 200, `RSC /blog/world -> ${res.status}\n${log()}`);
    const ct = res.headers.get("content-type") ?? "";
    assert(ct.includes("text/x-component"), `unexpected content-type ${ct}`);
  });

  await testAsync("serves a route handler", async () => {
    const res = await fetch(`${base}/api/time`);
    assert(res.status === 200, `GET /api/time -> ${res.status}`);
    const json = await res.json();
    assert(typeof json.now === "number", "route handler body");
  });
});

finish("nextjs-ppr");
