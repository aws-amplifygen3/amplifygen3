// Validates the `.amplify` bundle of a `trailingSlash: true` Next.js fixture,
// built by either the native adapter or the OpenNext path. Run by the
// nextjs-integration and nextjs-opennext-integration workflows.
//
//   node scripts/output-tests/nextjs-trailing-slash.mjs [amplifyDir]
//
// The router forwards /about/ to the compute as /about, so the trailing-slash
// redirect must live only in the deployment manifest: a copy in the compute
// would answer /about with a redirect back to /about/, forever.

import * as fs from "node:fs";
import * as path from "node:path";

import {
  resolveAmplifyDir,
  loadManifest,
  runSharedManifestChecks,
  test,
  assert,
  finish,
} from "./lib.mjs";

const amplifyDir = resolveAmplifyDir();
const manifest = loadManifest(amplifyDir);

console.log(`nextjs trailingSlash .amplify output — ${amplifyDir}`);
runSharedManifestChecks(manifest, amplifyDir);

// The route the router uses for `pathname`: the first unconditional match
// that ends routing. `headers` routes do not end it, so they are skipped.
function routeFor(pathname) {
  return manifest.routes.find(
    (r) =>
      !r.condition &&
      r.target?.kind !== "headers" &&
      new RegExp(r.source).test(pathname),
  );
}

function findFiles(dir, name) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : findFiles(full, name);
    }
    return entry.name === name ? [full] : [];
  });
}

test("redirects /about to /about/", () => {
  const route = routeFor("/about");
  // A target may name capture groups ("/$1/"), as Next's catch-all rule does.
  const location =
    route?.target?.kind === "redirect" &&
    "/about".replace(new RegExp(route.source), route.target.targetUri);
  assert(
    location === "/about/",
    `/about routes to ${JSON.stringify(route?.target)}`,
  );
});

test("sends /about/ to the compute, not to a redirect", () => {
  const target = routeFor("/about/")?.target;
  assert(
    target?.kind === "compute",
    `/about/ routes to ${JSON.stringify(target)}`,
  );
});

test("leaves none of Next's trailing-slash redirects in the compute", () => {
  const manifests = findFiles(
    path.join(amplifyDir, "compute"),
    "routes-manifest.json",
  );
  assert(manifests.length > 0, "no routes-manifest.json in the compute");
  for (const file of manifests) {
    const { redirects = [] } = JSON.parse(fs.readFileSync(file, "utf-8"));
    const internal = redirects.filter((r) => r.internal === true);
    assert(
      internal.length === 0,
      `${path.relative(amplifyDir, file)} has ${internal.length} internal redirect(s)`,
    );
  }
});

finish("nextjs-trailing-slash");
