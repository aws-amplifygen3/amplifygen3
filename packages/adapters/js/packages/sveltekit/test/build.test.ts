import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { build, isRedirectStub } from "../src/build.js";

/**
 * `build()` is the programmatic entry point: it reconstructs a Builder from a
 * finished `.svelte-kit/output` tree and runs the same pipeline the adapter
 * does. Exercised end to end here because that reconstruction has to agree
 * with what the pipeline reads (write* return values, config.kit, log).
 */
describe("build() over a .svelte-kit/output tree", () => {
  let app: string;
  const w = (rel: string, body = "x") => {
    const f = path.join(app, rel);
    fs.ensureDirSync(path.dirname(f));
    fs.writeFileSync(f, body);
  };
  const STUB =
    '<script>location.href="/login";</script><meta http-equiv="refresh" content="0;url=/login">';

  beforeEach(() => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), "sk-build-"));
    w(
      ".svelte-kit/output/server/index.js",
      "export const Server = class { init(){} async respond(){ return new Response('ok'); } };",
    );
    w(".svelte-kit/output/server/manifest.js", "export const manifest = {};");
    w(
      ".svelte-kit/output/server/manifest-full.js",
      "export const manifest = {};",
    );
    w(".svelte-kit/output/client/_app/immutable/entry/app.js", "// app");
    w(".svelte-kit/output/client/favicon.svg", "<svg/>");
    w(
      ".svelte-kit/output/prerendered/pages/about.html",
      "<!doctype html><html><body>about</body></html>",
    );
    // trailingSlash: "always" layout — the file is <route>/index.html.
    w(
      ".svelte-kit/output/prerendered/pages/faq/index.html",
      "<!doctype html><html><body>faq</body></html>",
    );
    // A real page that uses <meta http-equiv="refresh"> and has a large <head>:
    // must NOT be mistaken for SvelteKit's redirect stub.
    w(
      ".svelte-kit/output/prerendered/pages/live.html",
      `<!doctype html><html><head><meta http-equiv="refresh" content="30">${'<link rel="preload" href="/x.css" as="style">'.repeat(20)}</head><body>live board</body></html>`,
    );
    // What SvelteKit writes for a path the crawler reached that redirected.
    w(".svelte-kit/output/prerendered/pages/account.html", STUB);
    // Prerendered endpoint (`prerendered.assets`) and a prerendered dependency:
    // both are legitimate output and must survive stub removal.
    w(".svelte-kit/output/prerendered/pages/sitemap.xml", "<urlset/>");
    w(".svelte-kit/output/prerendered/dependencies/api/menu.json", "{}");
    w("package.json", JSON.stringify({ name: "app", type: "module" }));
  });
  afterEach(() => fs.removeSync(app));

  it("writes the artifact, keeps real pages static, and leaves redirect stubs to the compute", async () => {
    await build(app);
    const out = path.join(app, ".amplify");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(out, "deployment-manifest.json"), "utf8"),
    );
    type R = { source: string; target: { kind: string; targetUri?: string } };
    const routes: R[] = manifest.routes;
    const fileRoute = (p: string) =>
      routes.find(
        (r) =>
          (r.target.kind === "static" || r.target.kind === "rewrite") &&
          new RegExp(r.source).test(p),
      );
    const isStatic = (p: string) => fileRoute(p)?.target.kind === "static";
    // A page URL is rewritten to the file SvelteKit wrote for it.
    expect(fileRoute("/about")?.target, "/about → about.html").toMatchObject({
      kind: "rewrite",
      targetUri: "/about.html",
    });
    expect(fileRoute("/faq")?.target, "/faq → faq/index.html").toMatchObject({
      kind: "rewrite",
      targetUri: "/faq/index.html",
    });
    expect(
      fileRoute("/live")?.target,
      "/live (real page with meta refresh) is a page",
    ).toMatchObject({ kind: "rewrite", targetUri: "/live.html" });
    // The router resolves a rewrite target against the routes again, so each
    // page file must land on a static route, not the compute catch-all.
    for (const file of ["/about.html", "/faq/index.html", "/live.html"]) {
      expect(
        routes.find((r) => new RegExp(r.source).test(file))?.target.kind,
        `${file} resolves to static`,
      ).toBe("static");
    }
    expect(
      fileRoute("/account"),
      "/account (redirect stub) must not be served from a file",
    ).toBeUndefined();
    // writeClient's return fed the public-asset routes.
    expect(isStatic("/favicon.svg"), "/favicon.svg from writeClient").toBe(
      true,
    );
    expect(
      fs.existsSync(path.join(out, "static", "about.html")),
      "about.html copied",
    ).toBe(true);
    expect(
      fs.existsSync(path.join(out, "static", "faq", "index.html")),
      "faq/index.html kept",
    ).toBe(true);
    expect(
      fs.existsSync(path.join(out, "static", "account.html")),
      "account.html stub removed",
    ).toBe(false);
    expect(
      isStatic("/sitemap.xml"),
      "/sitemap.xml (prerendered endpoint) must be static",
    ).toBe(true);
    expect(
      fs.existsSync(path.join(out, "static", "sitemap.xml")),
      "sitemap.xml kept",
    ).toBe(true);
    expect(
      fs.existsSync(path.join(out, "static", "api", "menu.json")),
      "dependencies/api/menu.json kept",
    ).toBe(true);
  });
});

describe("isRedirectStub", () => {
  const STUB =
    '<script>location.href="/login?next=%2Faccount";</script><meta http-equiv="refresh" content="0;url=/login?next=%2Faccount">';
  it("matches SvelteKit's exact redirect stub, with or without trailing newline", () => {
    expect(isRedirectStub(STUB)).toBe(true);
    expect(isRedirectStub(STUB + "\n")).toBe(true);
  });
  it("does not match a real page that merely contains a meta refresh", () => {
    expect(
      isRedirectStub(
        '<!doctype html><html><head><meta http-equiv="refresh" content="30"></head><body>x</body></html>',
      ),
    ).toBe(false);
    expect(isRedirectStub("<html><body>plain</body></html>")).toBe(false);
  });
});
