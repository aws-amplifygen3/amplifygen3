// Runs against packages/astro/test/e2e/fixtures/edge-locals-e2e-app, built with
// `middlewareMode: "edge"`. Middleware runs in its own compute and hands
// `Astro.locals` to the render compute in a signed request header. The emulator
// drops middleware edits to request headers the platform reserves, as the
// platform does, so a transport header under a reserved name fails here.
import { createHmac } from "node:crypto";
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

const LOCALS_HEADER = "amplify-astro-locals";
const KEY_FILE = ".amplify-astro-locals-key";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);
runSharedManifestChecks(manifest, amplifyDir);

test("deploys middleware as its own compute ahead of routing", () => {
  assertEqual(
    manifest.middleware?.preCache?.computeName,
    "middleware",
    "preCache compute",
  );
});

const keyFile = (compute) =>
  path.join(amplifyDir, "compute", compute, KEY_FILE);
test("ships one signing key to both computes", () => {
  for (const compute of ["default", "middleware"]) {
    assert(fs.existsSync(keyFile(compute)), `no ${KEY_FILE} in ${compute}`);
  }
  assertEqual(
    fs.readFileSync(keyFile("default"), "utf8"),
    fs.readFileSync(keyFile("middleware"), "utf8"),
    "keys differ",
  );
});

const buildKey = fs.readFileSync(keyFile("default"), "utf8").trim();
function signed(locals, key) {
  const payload = JSON.stringify(locals);
  const signature = createHmac("sha256", key)
    .update(payload)
    .digest("base64url");
  return `${Buffer.from(payload).toString("base64url")}.${signature}`;
}
const intruder = { user: { name: "mallory", role: "admin" } };

async function get(origin, urlPath, headers = {}) {
  const response = await fetch(`${origin}${urlPath}`, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, body: await response.text() };
}

await serve(amplifyDir, async (origin, log) => {
  const check = async (name, fn) =>
    testAsync(name, async () => {
      try {
        await fn();
      } catch (err) {
        throw new Error(`${err.message}\n--- emulator log ---\n${log()}`);
      }
    });

  await check("renders the locals middleware set on an SSR page", async () => {
    const { status, body } = await get(origin, "/ssr");
    assertEqual(status, 200, "/ssr status");
    assert(body.includes("user=[ada:reader]"), `no locals in: ${body}`);
    assert(body.includes("stamp=[MW-RAN-/ssr]"), `no stamp in: ${body}`);
    assert(body.includes("transport=[clean]"), "transport header leaked");
  });

  await check("hands the locals to an endpoint", async () => {
    const { status, body } = await get(origin, "/api/locals.json");
    assertEqual(status, 200, "endpoint status");
    const json = JSON.parse(body);
    assertEqual(json.locals?.user?.name, "ada", "endpoint locals.user.name");
    assertEqual(json.transport, "clean", "endpoint transport");
  });

  await check(
    "overwrites a client-sent value with middleware's own",
    async () => {
      const { status, body } = await get(origin, "/ssr", {
        [LOCALS_HEADER]: signed(intruder, "attacker-key"),
      });
      assertEqual(status, 200, "forged /ssr status");
      assert(body.includes("user=[ada:reader]"), `lost locals: ${body}`);
      assert(!body.includes("mallory"), "forged locals rendered");
    },
  );

  await check(
    "clears a replayed value signed with this build's key",
    async () => {
      const { status, body } = await get(origin, "/no-locals", {
        [LOCALS_HEADER]: signed(intruder, buildKey),
      });
      assertEqual(status, 200, "replayed /no-locals status");
      assert(body.includes("locals=[{}]"), `locals not cleared: ${body}`);
      assert(!body.includes("mallory"), "replayed locals rendered");
    },
  );

  await check("renders without locals over the size limit", async () => {
    const { status, body } = await get(origin, "/too-big");
    assertEqual(status, 200, "/too-big status");
    assert(body.includes("stamp=[NO-LOCALS]"), `oversize locals: ${body}`);
  });
});

finish("astro edge locals");
