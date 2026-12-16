// Serves the `.amplify` bundle emitted from the Node.js adapter's cwd-relative
// fixture through the hosting emulator and checks the server's working
// directory over HTTP. Run by the nodejs-integration workflow after the fixture
// build.
//
//   node scripts/output-tests/nodejs-cwd-relative.mjs [amplifyDir]
//
// The fixture (packages/nodejs/test/fixtures/cwd-relative) is a standalone
// server with a nested entry, lib/server.js, that reads public/, views/ and a
// data file through paths resolved against process.cwd(). The emulator starts
// compute with the compute root as its working directory, as the platform does,
// while the application is packaged under its app/ directory. Unless the
// launcher runs the server from app/, /cwd reports the compute root and every
// file route returns 500 ENOENT.
//
// The shared manifest checks are not used: they require a static directory,
// and a standalone server emits `staticAssets: ""`.

import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveAmplifyDir,
  loadManifest,
  serve,
  test,
  testAsync,
  assert,
  assertEqual,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`nodejs cwd-relative output — ${amplifyDir}`);

const compute = manifest.compute?.default;
const appDir = path.join(
  fs.realpathSync(amplifyDir),
  compute?.directory ?? "compute/default",
  "app",
);

test("routes every path to the default compute with no static origin", () => {
  assertEqual(manifest.staticAssets, "", "staticAssets");
  assertEqual(manifest.routes.length, 1, "route count");
  assertEqual(manifest.routes[0].target?.kind, "compute", "route target kind");
  assertEqual(
    manifest.routes[0].target?.computeName,
    "default",
    "route compute",
  );
});

test("packages the cwd-relative files under app/", () => {
  for (const file of [
    "lib/server.js",
    "public/hello.txt",
    "views/index.html",
    "data.txt",
  ]) {
    assert(
      fs.existsSync(path.join(appDir, file)),
      `${file} missing from ${appDir}`,
    );
  }
});

const expectedBodies = {
  "/hello.txt": "hello from public\n",
  "/view": "<p>rendered from views</p>\n",
  "/data": "data from project root\n",
};

await serve(amplifyDir, async (origin) => {
  const get = (urlPath, method = "GET") =>
    fetch(`${origin}${urlPath}`, {
      method,
      signal: AbortSignal.timeout(10_000),
    });

  await testAsync("runs the server from the app directory", async () => {
    const response = await get("/cwd");
    assertEqual(response.status, 200, "/cwd status");
    assertEqual(await response.text(), appDir, "/cwd body");
  });

  for (const [urlPath, body] of Object.entries(expectedBodies)) {
    await testAsync(`serves ${urlPath} read relative to cwd`, async () => {
      const response = await get(urlPath);
      const text = await response.text();
      assertEqual(response.status, 200, `${urlPath} status (body: ${text})`);
      assertEqual(
        response.headers.get("content-type"),
        "text/plain; charset=utf-8",
        `${urlPath} content-type`,
      );
      assertEqual(text, body, `${urlPath} body`);
    });
  }

  await testAsync(
    "answers HEAD /hello.txt like GET, without a body",
    async () => {
      const response = await get("/hello.txt", "HEAD");
      assertEqual(response.status, 200, "HEAD status");
      assertEqual(
        response.headers.get("content-length"),
        String(Buffer.byteLength(expectedBodies["/hello.txt"])),
        "HEAD content-length",
      );
      assertEqual(await response.text(), "", "HEAD body");
    },
  );

  await testAsync("still answers an unknown path from the server", async () => {
    const response = await get("/no/such/path");
    assertEqual(response.status, 404, "unknown path status");
    assertEqual(await response.text(), "not found", "unknown path body");
  });
});

finish("nodejs cwd-relative");
