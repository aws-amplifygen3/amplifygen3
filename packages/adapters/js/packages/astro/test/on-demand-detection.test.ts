import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { buildOutputFromHookData } from "../src/integration";
import { generateMiddlewareSection } from "../src/adapter/manifest_generator";

/**
 * Which routes imply the deployment needs a server.
 *
 * Classification is driven by Astro's per-route `distURL` — the files that route
 * emitted — because both disk-scan heuristics were wrong in one direction: an
 * HTML-only scan cannot see endpoint output, so a static site's `/feed.xml` looked
 * on-demand; a non-HTML scan sees too much, mistaking `public/feed/news.xml` for the
 * output of an on-demand `/feed/[slug].xml`.
 *
 * Measured on Astro 5.17: `astro:build:done` supplies `distURL` but omits
 * `isPrerendered`, while `astro:routes:resolved` supplies the flag and no `distURL`.
 */
let distDir: string;

beforeEach(async () => {
  distDir = await fs.mkdtemp(path.join(os.tmpdir(), "astro-ondemand-"));
  await fs.ensureDir(path.join(distDir, "client"));
});

afterEach(async () => {
  await fs.remove(distDir);
});

function build(routes: any[]) {
  return buildOutputFromHookData(routes, distDir, "", "ignore", true);
}

/** An emitted output file, returned as Astro returns it: a URL under dist. */
async function emitted(relative: string): Promise<URL> {
  const full = path.join(distDir, "client", relative);
  await fs.ensureDir(path.dirname(full));
  await fs.writeFile(full, "x");
  return new URL(`file://${full}`);
}

describe("endpoints", () => {
  it("omits a prerendered endpoint from the compute routes entirely", async () => {
    // Astro strips the page function for prerendered routes, so a compute route
    // for one answers FailedToFindPageMapSSR and the request 404s. The emitted
    // file is served from static output instead.
    const output = build([
      {
        type: "endpoint",
        route: "/feed.xml",
        pathname: "/feed.xml",
        distURL: [await emitted("feed.xml")],
      },
    ]);

    expect(output.ssrRoutes["/feed.xml"]).toBeUndefined();
    // Served by an explicit static route rather than the catch-all.
    expect(output.staticFirstPaths).toContain("/feed.xml");
  });

  it("keeps an on-demand endpoint as a compute route", () => {
    const output = build([
      {
        type: "endpoint",
        route: "/api/search.json",
        pathname: "/api/search.json",
        isPrerendered: false,
        distURL: [],
      },
    ]);

    expect(output.ssrRoutes["/api/search.json"]).toBeDefined();
    expect(
      output.ssrRoutes["/api/search.json"]?.prerenderedFallback,
    ).toBeFalsy();
  });

  it("serves a prerendered DYNAMIC endpoint's children from static, and keeps its compute route", async () => {
    // Measured: for a `prerender = true` dynamic endpoint, `app.match()` returns
    // NONE for covered AND uncovered params, so the compute cannot serve the built
    // files — they need their own static routes, emitted ahead of any compute
    // route. With those in place it is safe to keep the template's compute route
    // too, so a param the server can render is not locked out.
    const output = build([
      {
        type: "endpoint",
        route: "/feed/[slug].xml",
        patternRegex: /^\/feed\/([^/]+)\.xml$/,
        distURL: [
          await emitted("feed/all.xml"),
          await emitted("feed/news.xml"),
        ],
      },
    ]);

    expect(output.staticFirstPaths).toEqual(
      expect.arrayContaining(["/feed/all.xml", "/feed/news.xml"]),
    );
    // Kept, but not evidence the app needs a server.
    expect(output.ssrRoutes["/feed/[slug].xml"]?.prerenderedFallback).toBe(
      true,
    );
  });

  it("is not fooled by a public/ file that matches an on-demand endpoint", async () => {
    // The regression this design exists to prevent: `public/feed/news.xml` lands
    // in the same output tree and matches `/feed/[slug].xml`. Treating it as this
    // route's output would drop the compute and 404 every live request.
    await emitted("feed/news.xml");

    const output = build([
      {
        type: "endpoint",
        route: "/feed/[slug].xml",
        patternRegex: /^\/feed\/([^/]+)\.xml$/,
        isPrerendered: false,
        distURL: [],
      },
    ]);

    const entry = output.ssrRoutes["/feed/[slug].xml"];
    expect(entry).toBeDefined();
    expect(entry?.prerenderedFallback).toBeFalsy();
    // The public file still wins the exact path — Astro resolves it that way — but
    // it must not be mistaken for this route's own output.
    expect(output.staticFirstPaths).toContain("/feed/news.xml");
  });
});

describe("pages", () => {
  it("registers a prerendered page from its emitted output", async () => {
    const output = build([
      {
        type: "page",
        route: "/about",
        pathname: "/about",
        distURL: [await emitted("about/index.html")],
      },
    ]);

    expect(output.pages["/about"]).toMatchObject({ isStatic: true });
    expect(output.ssrRoutes["/about"]).toBeUndefined();
  });

  it("keeps an on-demand page as a compute route", () => {
    const output = build([
      {
        type: "page",
        route: "/live",
        pathname: "/live",
        isPrerendered: false,
        distURL: [],
      },
    ]);

    expect(output.ssrRoutes["/live"]).toBeDefined();
    expect(output.ssrRoutes["/live"]?.prerenderedFallback).toBeFalsy();
  });

  it("expands a prerendered dynamic page into its emitted children", async () => {
    const output = build([
      {
        type: "page",
        route: "/blog/[slug]",
        patternRegex: /^\/blog\/([^/]+)$/,
        distURL: [
          await emitted("blog/hello/index.html"),
          await emitted("blog/world/index.html"),
        ],
      },
    ]);

    expect(output.pages["/blog/hello"]).toMatchObject({ isStatic: true });
    expect(output.pages["/blog/world"]).toMatchObject({ isStatic: true });
    // The template stays as a safety net for params getStaticPaths did not cover,
    // but it is not evidence the app needs a server.
    expect(output.ssrRoutes["/blog/[slug]"]?.prerenderedFallback).toBe(true);
  });
});

describe("framework-injected routes", () => {
  it("never counts server islands as evidence of on-demand rendering", () => {
    // Astro registers this route in every app, static ones included, so counting
    // it would mean no app is ever compute-less.
    const output = build([
      {
        type: "page",
        route: "/_server-islands/[name]",
        patternRegex: /^\/_server-islands\/([^/]+)$/,
        isPrerendered: false,
        distURL: [],
      },
    ]);

    expect(
      output.ssrRoutes["/_server-islands/[name]"]?.prerenderedFallback,
    ).toBe(true);
  });
});

describe("multiple outputs from one route", () => {
  it("registers every emitted page, as Astro i18n fallback produces", async () => {
    // Measured: with `i18n.fallback`, Astro lists BOTH the default-locale page and
    // each fallback-locale copy under the same route's `distURL`
    // (`about/index.html` plus `fr/about/index.html`). Reading only the first left
    // the copies to the catch-all — served, but with catch-all caching and no
    // protection from a compute route claiming the path first.
    const output = build([
      {
        type: "page",
        route: "/about",
        pathname: "/about",
        distURL: [
          await emitted("about/index.html"),
          await emitted("fr/about/index.html"),
        ],
      },
    ]);

    expect(output.pages["/about"]).toMatchObject({ isStatic: true });
    expect(output.pages["/fr/about"]).toMatchObject({ isStatic: true });
  });
});

/**
 * The emitted-file list the narrowed middleware matcher is built from.
 *
 * Lives here because this is where the output tree is real: the matcher tests construct
 * that list by hand, so on their own they cannot tell whether anything actually fills
 * it — and a build that reported nothing would silently fall back to excluding every
 * file-shaped URL, which is the behaviour the list exists to replace.
 */
describe("static file paths reported to the manifest", () => {
  it("names public/ assets and prerendered endpoint output, not HTML", async () => {
    await emitted("logo.png");
    await emitted("fonts/inter.woff2");
    await emitted("_astro/app.CafeBabe.js");
    const output = build([
      {
        type: "page",
        route: "/about",
        pathname: "/about",
        distURL: [await emitted("about/index.html")],
      },
      {
        type: "endpoint",
        route: "/feed.xml",
        pathname: "/feed.xml",
        distURL: [await emitted("feed.xml")],
      },
    ]);

    expect(output.staticFilePaths).toContain("/logo.png");
    expect(output.staticFilePaths).toContain("/fonts/inter.woff2");
    expect(output.staticFilePaths).toContain("/feed.xml");
    // Pages are matched by route, and `_astro/` is excluded by prefix.
    expect(output.staticFilePaths).not.toContain("/about/index.html");
    expect(output.staticFilePaths!.some((p) => p.startsWith("/_astro/"))).toBe(
      false,
    );
  });

  it("carries through to the matcher, so an asset is skipped and a legacy URL is not", async () => {
    // The whole chain: files on disk → build output → the pattern the router evaluates.
    await emitted("logo.png");
    const output = build([
      {
        type: "page",
        route: "/",
        pathname: "/",
        distURL: [await emitted("index.html")],
      },
    ]);

    const section = generateMiddlewareSection(
      true,
      output,
      undefined,
      "routes",
    );
    const reaches = (p: string) =>
      section!.preCache.matcher.some((m) => new RegExp(m.source).test(p));

    expect(reaches("/logo.png")).toBe(false);
    expect(reaches("/legacy/feed.xml")).toBe(true);
  });

  it("is stable across builds of the same tree", async () => {
    // The manifest is compared between deployments; an unordered list would show a diff
    // on every build.
    await emitted("b.png");
    await emitted("a.png");
    const first = build([]).staticFilePaths;

    expect(first).toEqual([...first!].sort());
  });
});

describe("pages reported but not emitted", () => {
  it("drops a fallback page Astro listed in distURL but did not write", async () => {
    // i18n fallback { es: "en" } with a REAL src/pages/es/index.astro: Astro lists
    // es/index.html under the en route's distURL yet skips rendering it (the real
    // page wins). Registering it pointed the static copy at a file that does not
    // exist and failed the build with ENOENT.
    const enHtml = await emitted("en/index.html");
    const esPhantom = new URL(
      `file://${path.join(distDir, "client", "es/index.html")}`,
    ); // never written
    const output = build([
      {
        type: "page",
        route: "/en",
        pathname: "/en",
        distURL: [enHtml, esPhantom],
      },
      {
        type: "page",
        route: "/es",
        pathname: "/es",
        isPrerendered: false,
        distURL: [],
      },
    ]);
    expect(output.pages["/en"]).toBeDefined();
    expect(output.pages["/es"]).toBeUndefined();
    // The real /es route is still served by the compute.
    expect(output.ssrRoutes["/es"]).toBeDefined();
  });

  it("keeps a fallback page that Astro did write", async () => {
    const output = build([
      {
        type: "page",
        route: "/about",
        pathname: "/about",
        distURL: [
          await emitted("about/index.html"),
          await emitted("es/about/index.html"),
        ],
      },
    ]);
    expect(Object.keys(output.pages).sort()).toEqual(["/about", "/es/about"]);
  });
});
