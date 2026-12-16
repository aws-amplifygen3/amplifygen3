// Validates the `.amplify` bundle of the Next.js RSC navigation fixture
// (packages/nextjs/test/fixtures/rsc-navigation-fixture), then serves it and
// sends each request shape the App Router client uses. Run by the
// nextjs-integration workflow, once as is and once with a basePath and
// trailingSlash.
//
//   node scripts/output-tests/nextjs-rsc-navigation.mjs [amplifyDir]
//
// A client-side navigation fetches the target page's URL with `RSC: 1` and
// only accepts a flight payload (`text/x-component`); HTML makes the browser
// reload the page. A segment prefetch adds `Next-Router-Prefetch: 1` and
// `Next-Router-Segment-Prefetch: <key>`, and its answer is discarded without
// `x-nextjs-postponed: 2`. Every fully static page must answer all of them from
// the payloads the build wrote, and still answer a document request with HTML.

import * as fs from "node:fs";
import * as path from "node:path";

import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  test,
  testAsync,
  assert,
  assertEqual,
  serve,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);
const basePath = process.env.RSC_FIXTURE_BASE_PATH ?? "";
const trailingSlash = process.env.RSC_FIXTURE_TRAILING_SLASH === "true";
const staticDir = path.join(amplifyDir, "static");

console.log(
  `nextjs RSC navigation .amplify output — ${amplifyDir} (basePath "${basePath}", trailingSlash ${trailingSlash})`,
);
runSharedManifestChecks(manifest, amplifyDir);

// Each fully static page: its URL and its payload files' base name.
const pages = [
  { name: "root", route: "/", file: "index" },
  { name: "page", route: "/about", file: "about" },
  { name: "nested layout", route: "/guides/intro", file: "guides/intro" },
  { name: "generateStaticParams", route: "/blog/hello", file: "blog/hello" },
].map((p) => {
  const url =
    p.route === "/"
      ? basePath
        ? `${basePath}${trailingSlash ? "/" : ""}`
        : "/"
      : `${basePath}${p.route}${trailingSlash ? "/" : ""}`;
  return { ...p, url };
});

const staticFile = (rel) => {
  const file = path.join(staticDir, basePath, rel);
  assert(
    fs.existsSync(file),
    `the build wrote no ${path.relative(amplifyDir, file)}`,
  );
  return fs.readFileSync(file);
};

const RSC = { rsc: "1" };
const segmentPrefetch = (key) => ({
  rsc: "1",
  "next-router-prefetch": "1",
  "next-router-segment-prefetch": key,
});

test("gives every header-conditioned rewrite a compute fallback", () => {
  const conditioned = manifest.routes.filter(
    (r) => r.condition && r.target?.kind === "rewrite",
  );
  assert(
    conditioned.length > 0,
    "no header-conditioned rewrites in the manifest",
  );
  for (const r of conditioned) {
    assertEqual(r.fallback?.kind, "compute", `${r.target.targetUri} fallback`);
  }
});

await serve(amplifyDir, async (base, log) => {
  const get = async (url, headers = {}, method = "GET") => {
    const res = await fetch(`${base}${url}`, { method, headers });
    const body = Buffer.from(await res.arrayBuffer());
    return { res, body };
  };
  const type = (res) => (res.headers.get("content-type") ?? "").split(";")[0];

  for (const page of pages) {
    await testAsync(
      `${page.name} ${page.url}: a document request gets the HTML`,
      async () => {
        const { res, body } = await get(page.url);
        assertEqual(res.status, 200, `GET ${page.url}\n${log()}`);
        assertEqual(type(res), "text/html", `GET ${page.url} content-type`);
        assert(
          body.equals(staticFile(`${page.file}.html`)),
          `GET ${page.url} is not ${page.file}.html`,
        );
      },
    );

    await testAsync(
      `${page.name} ${page.url}: a navigation gets the flight payload`,
      async () => {
        const url = `${page.url}?_rsc=nav`;
        const { res, body } = await get(url, RSC);
        assertEqual(res.status, 200, `RSC GET ${url}\n${log()}`);
        assertEqual(
          type(res),
          "text/x-component",
          `RSC GET ${url} content-type`,
        );
        assert(
          body.equals(staticFile(`${page.file}.rsc.html`)),
          `RSC GET ${url} is not ${page.file}.rsc.html`,
        );
        assert(
          (res.headers.get("cache-control") ?? "").includes("no-store"),
          `RSC GET ${url} cache-control ${res.headers.get("cache-control")}: a URL-keyed cache could store the payload`,
        );
        assert(
          (res.headers.get("vary") ?? "").toLowerCase().includes("rsc"),
          `RSC GET ${url} vary ${res.headers.get("vary")}`,
        );

        // The same URL right after: still the document.
        const doc = await get(url);
        assertEqual(
          type(doc.res),
          "text/html",
          `GET ${url} after an RSC request`,
        );
      },
    );

    await testAsync(
      `${page.name} ${page.url}: a HEAD navigation gets the payload's headers`,
      async () => {
        const { res } = await get(`${page.url}?_rsc=head`, RSC, "HEAD");
        assertEqual(res.status, 200, `RSC HEAD ${page.url}`);
        assertEqual(
          type(res),
          "text/x-component",
          `RSC HEAD ${page.url} content-type`,
        );
      },
    );

    await testAsync(
      `${page.name} ${page.url}: a segment prefetch gets the prerendered segment`,
      async () => {
        const url = `${page.url}?_rsc=tree`;
        const { res, body } = await get(url, segmentPrefetch("/_tree"));
        assertEqual(res.status, 200, `segment GET ${url}\n${log()}`);
        assertEqual(
          type(res),
          "text/x-component",
          `segment GET ${url} content-type`,
        );
        assertEqual(
          res.headers.get("x-nextjs-postponed"),
          "2",
          `segment GET ${url} x-nextjs-postponed`,
        );
        assert(
          body.equals(
            staticFile(`${page.file}.segments/_tree.segment.rsc.html`),
          ),
          `segment GET ${url} is not ${page.file}.segments/_tree.segment.rsc.html`,
        );
      },
    );
  }

  // `serve` returns once `GET /` answers, and the static routes answer it
  // while the compute may still be starting (502). Wait for the compute
  // before the checks that need it.
  const isrUrl = `${basePath}/isr${trailingSlash ? "/" : ""}`;
  await testAsync("the compute starts within 60s", async () => {
    const deadline = Date.now() + 60_000;
    let status = 0;
    while (Date.now() < deadline) {
      status = (await fetch(`${base}${isrUrl}`)).status;
      if (status !== 502) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`GET ${isrUrl} still ${status} after 60s\n${log()}`);
  });

  const about = pages[1];
  await testAsync(
    "a segment the build did not prerender goes to the compute",
    async () => {
      // Next checks `_rsc` against the headers and redirects to the right value;
      // fetch follows it with the same headers.
      const { res, body } = await get(
        `${about.url}?_rsc=other`,
        segmentPrefetch("/_none"),
      );
      assertEqual(res.status, 404, `unknown segment\n${log()}`);
      assertEqual(
        res.headers.get("x-nextjs-postponed"),
        "2",
        "unknown segment x-nextjs-postponed",
      );
      assertEqual(body.length, 0, "unknown segment body");
    },
  );

  await testAsync(
    "an ISR page's navigation is still answered by the compute",
    async () => {
      const url = isrUrl;
      const { res } = await get(`${url}?_rsc=isr`, RSC);
      assertEqual(res.status, 200, `RSC GET ${url}\n${log()}`);
      assertEqual(type(res), "text/x-component", `RSC GET ${url} content-type`);
    },
  );
});

finish("nextjs RSC navigation");
