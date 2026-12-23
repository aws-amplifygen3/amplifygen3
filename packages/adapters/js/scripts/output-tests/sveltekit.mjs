// Validates the `.amplify` bundle emitted by the SvelteKit integration fixture.
// Run by the sveltekit-integration workflow after the fixture build.
//
//   node scripts/output-tests/sveltekit.mjs [amplifyDir]
//
// The fixtures exercise immutable assets under the configured TEST_APP_DIR,
// literal prerendered URL paths, the remaining SSR pages / API / redirects, and
// the app directory URLs only SvelteKit's server answers: env.js and remote
// function calls.

import * as fs from "node:fs";
import * as path from "node:path";
import { checkStreams } from "./sveltekit-streams.mjs";
import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  findRoute,
  test,
  assert,
  assertEqual,
  finish,
  serve,
  testAsync,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);
const appDir = process.env.TEST_APP_DIR || "_app";
// The emulator's compute inherits this process's environment: a value the
// build never saw proves /<appDir>/env.js came from the running server.
const runtimeEnv = `runtime-${process.pid}`;
process.env.PUBLIC_FIXTURE_ENV = runtimeEnv;
const staticRoot = path.join(amplifyDir, manifest.staticAssets);

console.log(`sveltekit .amplify output — ${amplifyDir}`);
runSharedManifestChecks(manifest, amplifyDir);

test("catch-all route is ordered last", () => {
  const catchAll = findRoute(manifest, (r) => r.source === "^/.*$");
  if (catchAll) {
    assert(
      manifest.routes.indexOf(catchAll) === manifest.routes.length - 1,
      "catch-all route must be last (first-match-wins)",
    );
  }
});

test(`serves hashed SvelteKit assets immutably (/${appDir})`, () => {
  const staticRoute = findRoute(
    manifest,
    (r) =>
      r.target?.kind === "static" &&
      new RegExp(r.source).test(`/${appDir}/immutable/entry/app.js`),
  );
  assert(staticRoute, `no /${appDir} static route`);
  assert(
    staticRoute.target.cacheControl?.includes("immutable"),
    `/${appDir} should be immutable`,
  );
});

test("prerenders /about as a static asset route and file", () => {
  const about = findRoute(
    manifest,
    (r) => /about/.test(r.source) && r.target?.kind === "static",
  );
  assert(about, "no static route for /about");

  const aboutHtml = path.join(amplifyDir, manifest.staticAssets, "about.html");
  assert(fs.existsSync(aboutHtml), `/about not prerendered: ${aboutHtml}`);
});

test("routes remaining traffic (SSR pages, API, redirects) to compute", () => {
  const catchAll = findRoute(manifest, (r) => r.source === "^/.*$");
  assert(catchAll, "no catch-all route");
  assertEqual(
    catchAll.target?.kind,
    "compute",
    "catch-all should target compute",
  );
});

// SvelteKit encodes a remote function argument with devalue, then URL-safe
// base64 without padding. For a single ASCII string, devalue's output is the
// same as JSON.stringify([value]).
const remoteArg = (value) =>
  Buffer.from(JSON.stringify([value])).toString("base64url");

/** The `<hash>` of fixture.remote.js, from its prerendered buildInfo file. */
function remoteHash() {
  const dir = path.join(staticRoot, appDir, "remote");
  assert(fs.existsSync(dir), `no prerendered remote functions in ${dir}`);
  const hash = fs
    .readdirSync(dir)
    .find((entry) => fs.existsSync(path.join(dir, entry, "buildInfo")));
  assert(hash, `no prerendered buildInfo under ${dir}`);
  return hash;
}

test(`writes no /${appDir}/env.js file: the server answers it`, () => {
  assert(
    !fs.existsSync(path.join(staticRoot, appDir, "env.js")),
    "a static env.js would freeze build-time values",
  );
});

await serve(amplifyDir, async (base) => {
  for (const [urlPath, slug] of [
    ["/cases/normal", "normal"],
    ["/cases/release(1)", "release(1)"],
    ["/cases/file*", "file*"],
    ["/cases/[slug]", "[slug]"],
    ["/cases/%5Bslug%5D", "[slug]"],
  ]) {
    await testAsync(`serves the prerendered page for ${urlPath}`, async () => {
      const response = await fetch(`${base}${urlPath}`);
      assertEqual(response.status, 200, urlPath);
      const html = await response.text();
      const marker = /data-prerender-case="([^"]+)"/.exec(html)?.[1];
      assertEqual(marker, slug, `${urlPath} must serve its own page`);
    });
  }

  for (const urlPath of [
    "/cases/release1",
    "/cases/fileeeee",
    "/cases/unrelated",
  ]) {
    await testAsync(`returns 404 for ${urlPath}`, async () => {
      const response = await fetch(`${base}${urlPath}`);
      assertEqual(response.status, 404, urlPath);
      await response.body?.cancel();
    });
  }
  await testAsync(
    `serves built JavaScript under /${appDir} immutably`,
    async () => {
      const immutableDir = path.join(
        amplifyDir,
        manifest.staticAssets,
        appDir,
        "immutable",
      );
      const scripts = [];
      function collect(directory) {
        for (const entry of fs.readdirSync(directory, {
          withFileTypes: true,
        })) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory()) collect(file);
          else if (entry.isFile() && entry.name.endsWith(".js"))
            scripts.push(file);
        }
      }
      assert(fs.existsSync(immutableDir), `no built assets in ${immutableDir}`);
      collect(immutableDir);
      assert(scripts.length > 0, "no built JavaScript assets");
      for (const file of scripts) {
        const relative = path
          .relative(immutableDir, file)
          .split(path.sep)
          .join("/");
        const urlPath = `/${appDir}/immutable/${relative}`;
        const response = await fetch(`${base}${urlPath}`, {
          signal: AbortSignal.timeout(10_000),
        });
        assertEqual(response.status, 200, urlPath);
        assert(
          response.headers.get("cache-control")?.includes("immutable"),
          `${urlPath} should be immutable`,
        );
        const body = Buffer.from(await response.arrayBuffer());
        assert(
          body.equals(fs.readFileSync(file)),
          `${urlPath} must serve its built JavaScript`,
        );
      }
    },
  );

  await testAsync(
    "prerendered page with dynamic public env imports env.js",
    async () => {
      const response = await fetch(`${base}/env-public`);
      assertEqual(response.status, 200, "/env-public");
      const html = await response.text();
      assert(
        html.includes(`${appDir}/env.js`),
        `/env-public must import /${appDir}/env.js before hydrating`,
      );
    },
  );

  await testAsync(
    `/${appDir}/env.js serves the runtime public env`,
    async () => {
      const response = await fetch(`${base}/${appDir}/env.js`);
      assertEqual(response.status, 200, `/${appDir}/env.js`);
      assert(
        response.headers.get("content-type")?.includes("javascript"),
        "env.js must be JavaScript",
      );
      const body = await response.text();
      assert(
        body.startsWith("export const env="),
        `unexpected env.js: ${body}`,
      );
      assert(
        body.includes(runtimeEnv),
        `env.js lacks the runtime value: ${body}`,
      );
    },
  );

  const hash = remoteHash();

  await testAsync(
    "serves a prerendered remote function from static",
    async () => {
      const urlPath = `/${appDir}/remote/${hash}/buildInfo`;
      const response = await fetch(`${base}${urlPath}`);
      assertEqual(response.status, 200, urlPath);
      assert(
        !response.headers.get("cache-control")?.includes("immutable"),
        `${urlPath} is not content-hashed and must not be immutable`,
      );
      assert(
        (await response.text()).includes("prerendered remote"),
        `${urlPath} must serve the prerendered result`,
      );
    },
  );

  await testAsync(
    "a remote query reaches the server with its payload",
    async () => {
      const urlPath = `/${appDir}/remote/${hash}/echo?payload=${remoteArg("ping")}`;
      const response = await fetch(`${base}${urlPath}`);
      assertEqual(response.status, 200, urlPath);
      const body = await response.json();
      assertEqual(body.type, "result", JSON.stringify(body));
      assert(body.data.includes("query:ping"), JSON.stringify(body));
    },
  );

  // The remote form is not posted here: SvelteKit 3's client sends forms in its
  // own encoding. A browser test submits it.
  await testAsync(
    "an SSR page that imports remote functions renders",
    async () => {
      const response = await fetch(`${base}/remote`);
      assertEqual(response.status, 200, "/remote");
      const html = await response.text();
      assert(html.includes("data-form-result"), "/remote must render the form");
    },
  );

  await testAsync(
    "a remote command reaches the server with body and cookie",
    async () => {
      const urlPath = `/${appDir}/remote/${hash}/record`;
      const response = await fetch(`${base}${urlPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "fixture=c1",
          origin: base,
        },
        body: JSON.stringify({ payload: remoteArg("pong"), refreshes: [] }),
      });
      assertEqual(response.status, 200, urlPath);
      const body = await response.json();
      assertEqual(body.type, "result", JSON.stringify(body));
      assert(
        body.data.includes("command:pong:cookie=c1"),
        JSON.stringify(body),
      );
    },
  );

  await testAsync(`/${appDir}/version.json is not immutable`, async () => {
    const response = await fetch(`${base}/${appDir}/version.json`);
    assertEqual(response.status, 200, "version.json");
    assert(
      !response.headers.get("cache-control")?.includes("immutable"),
      "version.json changes on every deploy",
    );
    await response.body?.cancel();
  });

  await testAsync(`an unknown /${appDir}/ path is still a 404`, async () => {
    const response = await fetch(`${base}/${appDir}/missing.js`);
    assertEqual(response.status, 404, "missing.js");
    await response.body?.cancel();
  });
});

await checkStreams(amplifyDir, manifest);

finish("sveltekit");
