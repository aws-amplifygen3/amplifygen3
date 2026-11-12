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
  const serverApp = path.join(
    amplifyDir,
    "compute",
    "default",
    ".next",
    "server",
    "app",
  );
  for (const key of ["index", "blog/hello", "blog/world"]) {
    const html = path.join(serverApp, `${key}.html`);
    const meta = path.join(serverApp, `${key}.meta`);
    assert(fs.existsSync(html), `missing ${html}`);
    assert(fs.existsSync(meta), `missing ${meta}`);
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
