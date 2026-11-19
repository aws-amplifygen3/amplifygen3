// Validates the `.amplify` bundle of the Next.js PPR fixture
// (packages/nextjs/test/fixtures/ppr-fixture), then serves it and requests
// the partially prerendered pages. Run by the nextjs-ppr-integration workflow.
//
//   node scripts/output-tests/nextjs-ppr.mjs [amplifyDir]
//
// A partially prerendered page has a static shell and dynamic holes. The
// manifest routes such a page to the compute, and the compute carries the
// build's shells. At request time the cache handler serves only build-only
// shells (a fallback shell, or a key with an unresolved parameter segment);
// a concrete page such as / or /blog/hello misses and Next renders it per
// request, so it carries no `x-nextjs-prerender` header. Either way the
// response must show the shell AND the hole filled in from the request. A
// manifest check alone cannot see a request-time failure, so the pages are
// fetched through the hosting emulator.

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
  // The compute nests the app at its path relative to the repository root
  // (compute/default/<app path>/.next in a monorepo), so find the .next/server
  // directory rather than assume compute/default/.next.
  const computeRoot = path.join(amplifyDir, "compute", "default");
  const findServer = (dir, depth = 0) => {
    if (depth > 8 || !fs.existsSync(dir)) return undefined;
    const direct = path.join(dir, ".next", "server");
    if (fs.existsSync(direct)) return direct;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        !e.isDirectory() ||
        e.name === "node_modules" ||
        e.name.startsWith(".")
      )
        continue;
      const found = findServer(path.join(dir, e.name), depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  const server =
    findServer(computeRoot) ?? path.join(computeRoot, ".next", "server");
  // Next <= 16.3 writes a page's prerender to server/app/<page>.html. From
  // 16.4, an adapter build writes it to
  // server/route-cache/<RouteKind>/<sha256 of the source route>/$/<page>.html
  // (RouteKind is APP_PAGE for app pages) and the cache key carries that
  // prefix (next/dist/server/lib/route-cache-key).
  const routeCacheDir = path.join(server, "route-cache");
  const scopedRoots = fs.existsSync(routeCacheDir)
    ? fs
        .readdirSync(routeCacheDir)
        .flatMap((kind) =>
          fs
            .readdirSync(path.join(routeCacheDir, kind))
            .map((sha) => path.join(routeCacheDir, kind, sha, "$")),
        )
    : [];
  const locate = (key, suffix) => {
    const candidates = [
      path.join(server, "app", `${key}${suffix}`),
      ...scopedRoots.map((root) => path.join(root, `${key}${suffix}`)),
    ];
    return candidates.find((c) => fs.existsSync(c));
  };
  const listTree = (dir, depth = 0, out = []) => {
    if (!fs.existsSync(dir) || depth > 6) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "chunks" || entry.name === "node_modules") continue;
        listTree(full, depth + 1, out);
      } else if (/\.(html|meta|rsc)$/.test(entry.name)) {
        out.push(path.relative(server, full));
      }
    }
    return out;
  };
  for (const key of ["index", "blog/hello", "blog/world"]) {
    const html = locate(key, ".html");
    const meta = locate(key, ".meta");
    assert(
      html,
      `missing ${key}.html under ${server}/app or ${server}/route-cache/*/*/$\n` +
        `prerender files present under server/:\n  ${listTree(server).join("\n  ") || "(none)"}`,
    );
    assert(meta, `missing ${key}.meta next to ${html}`);
    const parsed = JSON.parse(fs.readFileSync(meta, "utf8"));
    assert(
      typeof parsed.postponed === "string",
      `${key}.meta has no postponed state; the page did not partially prerender`,
    );
  }
});

/**
 * Whether a rendered page shows `text` to the visitor. React 19 separates
 * adjacent text nodes with `<!-- -->` ("Post: <!-- -->hello"), and the content
 * of a resumed hole arrives in the stream as a Flight payload inside a
 * <script> ("viewer: ","ppr-fixture-check") rather than as literal markup, so
 * a plain substring match on the body misses both.
 */
function shows(body, text) {
  const words = text.split(" ");
  const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // In the HTML: the words, with React's optional `<!-- -->` between them.
  const markup = new RegExp(words.map(escape).join("\\s*(?:<!--\\s*-->)?\\s*"));
  if (markup.test(body)) return true;
  // In the Flight payload: ["viewer: ","ppr-fixture-check"], either as JSON
  // or as JSON inside a JavaScript string literal (quotes backslashed).
  const [head, ...rest] = words;
  const tail = rest.join(" ");
  return (
    body.includes(`"${head} ","${tail}"`) ||
    body.includes(`\\"${head} \\",\\"${tail}\\"`)
  );
}

await serve(amplifyDir, async (base, log) => {
  // Next sets `x-nextjs-prerender: 1` only when it served a prerendered entry
  // and resumed from its postponed state. The cache handler serves no shell for
  // a concrete key, so these pages must render per request and never carry it;
  // its presence would mean a shell was served for a key that may be stale.
  const notResumed = (res, page) =>
    assert(
      res.headers.get("x-nextjs-prerender") === null,
      `${page} was served from a prerendered shell; concrete pages render per request\n${log()}`,
    );

  await testAsync(
    "serves the home page per request with shell markup and the request's hole",
    async () => {
      const res = await fetch(`${base}/`, {
        headers: { "user-agent": "ppr-fixture-check" },
      });
      assert(res.status === 200, `GET / -> ${res.status}\n${log()}`);
      notResumed(res, "home page");
      const body = await res.text();
      assert(body.includes('data-testid="shell"'), "shell markup missing");
      assert(
        shows(body, "viewer: ppr-fixture-check"),
        "dynamic hole was not filled in from the request's headers",
      );
    },
  );

  await testAsync(
    "serves a prerendered blog post per request with its dynamic hole",
    async () => {
      const res = await fetch(`${base}/blog/hello`, {
        headers: { cookie: "session=abc" },
      });
      assert(res.status === 200, `GET /blog/hello -> ${res.status}\n${log()}`);
      notResumed(res, "/blog/hello");
      const body = await res.text();
      assert(shows(body, "Post: hello"), "post shell missing");
      assert(
        shows(body, "session: abc"),
        "cookie-dependent hole not filled in",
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
      shows(await res.text(), "Post: not-prerendered"),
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
