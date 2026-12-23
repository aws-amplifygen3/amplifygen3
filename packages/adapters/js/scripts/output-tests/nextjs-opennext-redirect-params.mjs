// Validates redirects with path params in the `.amplify` bundle emitted by the
// OpenNext redirect-params fixture. Run by the nextjs-opennext-integration
// workflow after `build:amplify`.
//
//   node scripts/output-tests/nextjs-opennext-redirect-params.mjs [amplifyDir]
//
// The fixture (packages/nextjs/test/opennext/fixtures/redirect-params-fixture)
// is a Pages Router app with i18n (en, fr) whose `redirects()` destinations use
// params. The router substitutes only `$N` capture references, so a `:param`
// left in a target reaches the client as written. Each expected status and
// `Location` below is what `next start` answers for the same build, including
// its 500 when a destination needs an optional param the request left out.

import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  redirectTargets,
  serve,
  test,
  testAsync,
  assert,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`nextjs-opennext-redirect-params .amplify output — ${amplifyDir}`);
runSharedManifestChecks(manifest, amplifyDir);

test("writes no :param into a redirect target", () => {
  const raw = redirectTargets(manifest).filter((r) =>
    /:[A-Za-z_]/.test(r.uri.replace(/^[a-z]+:/i, "")),
  );
  assert(raw.length === 0, `targets keep :params: ${JSON.stringify(raw)}`);
});

test("maps the locale and the reordered params to capture references", () => {
  const combo = manifest.routes.find(
    (r) =>
      /\(en\|fr\)\)\/r\/combo/.test(r.source) && r.target?.kind === "redirect",
  );
  assert(combo, "no edge redirect for /:locale/r/combo/:a/:b?");
  assert(
    combo.target.targetUri === "/$1/products/$3/$2",
    `combo target is ${combo.target.targetUri}`,
  );
});

test("sends a request without the optional param to the compute", () => {
  const combo = manifest.routes.filter((r) =>
    /\(en\|fr\)\)\/r\/combo/.test(r.source),
  );
  const kinds = combo.map((r) => r.target?.kind).join(",");
  assert(kinds === "redirect,compute", `combo routes are ${kinds}`);
  const [edge, compute] = combo.map((r) => new RegExp(r.source));
  assert(
    edge.test("/fr/r/combo/x/y") && !edge.test("/fr/r/combo/x"),
    "the edge redirect must match only with the optional segment",
  );
  assert(
    compute.test("/fr/r/combo/x"),
    "the compute route must match without it",
  );
});

await serve(amplifyDir, async (base, log) => {
  for (const [path, status, location] of [
    ["/fr/old/x", 308, "/fr/new/x"],
    ["/en/old/x", 308, "/new/x"],
    ["/fr/r/combo/x/y", 307, "/fr/products/y/x"],
    ["/en/r/combo/x/y", 307, "/products/y/x"],
    ["/r/combo/x/y", 307, "/products/y/x"],
    ["/fr/r/combo/x", 500, null],
    ["/en/r/combo/x", 500, null],
    ["/fr/r/rest/x/y/z", 307, "/fr/products/y/z/x"],
    ["/fr/r/rest/x", 307, "/fr/products/x"],
    ["/fr/r/q/x/y", 307, "/fr/products/x?x=y"],
    ["/fr/r/q/x", 307, "/fr/products/x?x=:b"],
    ["/fr/r/hash/7", 308, "/fr/products/1#h-7"],
    ["/fr/via?ref=5", 307, "/fr/products/5?ref=5"],
    ["/fr/old-home", 308, "/fr"],
    ["/old-home", 308, "/"],
  ]) {
    await testAsync(
      `${path} -> ${status} ${location ?? ""}`.trim(),
      async () => {
        const res = await fetch(`${base}${path}`, { redirect: "manual" });
        const got = res.headers.get("location");
        assert(
          res.status === status && got === location,
          `${path} -> ${res.status} ${got}\n${log()}`,
        );
      },
    );
  }
});

finish("nextjs-opennext-redirect-params");
