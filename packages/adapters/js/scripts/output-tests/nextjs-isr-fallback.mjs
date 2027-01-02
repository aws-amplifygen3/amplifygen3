// Validates the `.amplify` bundle of the Next.js ISR fallback fixture
// (packages/nextjs/test/fixtures/isr-fallback-fixture), then serves it and
// requests its pages. Run by the nextjs-integration workflow.
//
//   node scripts/output-tests/nextjs-isr-fallback.mjs [amplifyDir]
//
// The fixture's ISR pages render at build time and throw at runtime. Every
// request through the emulator is a cache miss that reaches the compute, so a
// failing render must still answer 200 with the build-time page (issue #153),
// marked `amplify-isr-fallback: build`, keeping its purge tags and an edge lifetime
// of at most 30 seconds. A healthy ISR page, a failing page with no
// prerender, and a failing dynamic page must behave as before.

import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  testAsync,
  assert,
  assertEqual,
  serve,
  finish,
} from "./lib.mjs";

// Kept equal to ISR_FALLBACK_HEADER in packages/nextjs/src/runtime/isr-fallback.ts.
const FALLBACK_HEADER = "amplify-isr-fallback";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`nextjs (ISR fallback) .amplify output — ${amplifyDir}`);
runSharedManifestChecks(manifest, amplifyDir);

function sMaxAge(response) {
  const match = /(?:^|,)\s*s-maxage=(\d+)/i.exec(
    response.headers.get("cache-control") ?? "",
  );
  return match ? Number(match[1]) : undefined;
}

await serve(amplifyDir, async (base, log) => {
  const get = (path, init) =>
    fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(30_000) });
  const withLog = (message) =>
    `${message}\n--- emulator and compute log ---\n${log()}`;

  await testAsync(
    "a failing ISR page answers 200 with its build-time page",
    async () => {
      const res = await get("/isr-throws");
      const body = await res.text();
      assertEqual(res.status, 200, withLog("/isr-throws status"));
      assert(
        body.includes("Rendered at build time"),
        "body is not the build-time page",
      );
      assertEqual(res.headers.get(FALLBACK_HEADER), "build", FALLBACK_HEADER);
    },
  );

  await testAsync("the fallback keeps the page's purge tags", async () => {
    const res = await get("/isr-throws");
    await res.arrayBuffer();
    const tags = (res.headers.get("x-amplify-cache-tags") ?? "").split(",");
    assert(
      tags.includes("_N_T_/isr-throws"),
      `x-amplify-cache-tags lacks _N_T_/isr-throws: ${tags.join(",")}`,
    );
  });

  await testAsync(
    "the fallback's edge lifetime is at most 30 seconds",
    async () => {
      const res = await get("/isr-throws");
      await res.arrayBuffer();
      const seconds = sMaxAge(res);
      assert(
        seconds !== undefined && seconds <= 30,
        `cache-control is ${res.headers.get("cache-control")}`,
      );
    },
  );

  await testAsync(
    "concurrent requests to a failing ISR page all answer 200",
    async () => {
      const statuses = await Promise.all(
        Array.from({ length: 12 }, async () => {
          const res = await get("/isr-throws");
          await res.arrayBuffer();
          return res.status;
        }),
      );
      assert(
        statuses.every((s) => s === 200),
        `statuses: ${statuses.join(",")}`,
      );
    },
  );

  await testAsync("HEAD to a failing ISR page answers 200", async () => {
    const res = await get("/isr-throws", { method: "HEAD" });
    assertEqual(res.status, 200, "HEAD status");
  });

  await testAsync(
    "a client navigation gets the build-time RSC payload",
    async () => {
      // `_rsc=` is the cache-busting value Next expects for a bare `rsc: 1`
      // request; a mismatch would be redirected.
      const res = await get("/isr-throws?_rsc=", { headers: { rsc: "1" } });
      await res.arrayBuffer();
      assertEqual(res.status, 200, "RSC status");
      assert(
        (res.headers.get("content-type") ?? "").includes("text/x-component"),
        `content-type is ${res.headers.get("content-type")}`,
      );
    },
  );

  await testAsync(
    "a prerendered path of a dynamic ISR route falls back too",
    async () => {
      const res = await get("/posts/built");
      const body = await res.text();
      assertEqual(res.status, 200, "/posts/built status");
      assert(
        body.includes("rendered at build time"),
        "body is not the build-time page",
      );
    },
  );

  await testAsync("a path with no prerender still answers 500", async () => {
    const res = await get("/posts/not-built");
    await res.arrayBuffer();
    assertEqual(res.status, 500, "/posts/not-built status");
    assertEqual(res.headers.get(FALLBACK_HEADER), null, FALLBACK_HEADER);
  });

  await testAsync("a failing dynamic page still answers 500", async () => {
    const res = await get("/dynamic-throws");
    await res.arrayBuffer();
    assertEqual(res.status, 500, "/dynamic-throws status");
  });

  await testAsync("a healthy ISR page is rendered as before", async () => {
    const res = await get("/healthy");
    const body = await res.text();
    assertEqual(res.status, 200, "/healthy status");
    assert(body.includes("Healthy page rendered"), "body");
    assertEqual(res.headers.get(FALLBACK_HEADER), null, FALLBACK_HEADER);
  });
});

finish("nextjs-isr-fallback");
