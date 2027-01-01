/**
 * Builds each fixture against the workspace adapter (a `file:` dependency) and
 * serves the emitted .amplify/ with the hosting emulator, asserting the
 * routing semantics the adapter promises: the same results `vite preview`
 * gives.
 */
import * as path from "path";
import { afterAll, describe, expect, it } from "vitest";
import {
  TestPipelineRunner,
  startEmulator,
  request,
  type PipelineConfig,
} from "../../../../test-utils/e2e";
import { viteFrameworkConfig } from "../framework-config";

const fixtureBasePath = path.join(__dirname, "fixtures");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const config: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 180_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: viteFrameworkConfig,
};

const runner = new TestPipelineRunner(config);
const fixtures = runner.discoverFixtures();
const byName = new Map(
  fixtures.map((fixturePath) => [path.basename(fixturePath), fixturePath]),
);

type Emulator = Awaited<ReturnType<typeof startEmulator>>;
const emulators: Emulator[] = [];
const builtFixtures: string[] = [];

afterAll(async () => {
  for (const emulator of emulators) await emulator.stop();
  for (const fixturePath of builtFixtures) {
    await runner.cleanup(fixturePath, "");
  }
});

async function buildAndServe(name: string): Promise<Emulator> {
  const fixturePath = byName.get(name);
  expect(fixturePath, `fixture ${name} discovered`).toBeTruthy();
  builtFixtures.push(fixturePath!);
  const install = await runner.runBuild(fixturePath!);
  expect(install.passed, install.error).toBe(true);
  const transform = await runner.runTransform(
    fixturePath!,
    path.join(fixturePath!, ".amplify"),
  );
  expect(transform.passed, transform.error).toBe(true);
  const emulator = await startEmulator({
    emulatorPath,
    outputDir: path.join(fixturePath!, ".amplify"),
    cwd: fixturePath!,
  });
  emulators.push(emulator);
  return emulator;
}

describe("vite e2e", () => {
  it("discovers the fixtures", () => {
    expect(byName.has("spa-app")).toBe(true);
    expect(byName.has("mpa-app")).toBe(true);
    expect(byName.has("base-app")).toBe(true);
    expect(byName.has("fullstack-app")).toBe(true);
  });

  describe("spa-app", () => {
    it("serves files, immutable assets, and the index fallback", async () => {
      const emulator = await buildAndServe("spa-app");
      const base = emulator.baseUrl;

      const home = await request(`${base}/`);
      expect(home.statusCode).toBe(200);
      expect(home.body).toContain("SPA-HOME");

      const robots = await request(`${base}/robots.txt`);
      expect(robots.statusCode).toBe(200);
      expect(robots.body).toContain("User-agent");

      const index = await request(`${base}/index.html`);
      expect(index.statusCode).toBe(200);

      const assetPath = index.body.match(/\/assets\/[^"]+\.js/)?.[0];
      expect(assetPath).toBeTruthy();
      const asset = await request(`${base}${assetPath}`);
      expect(asset.statusCode).toBe(200);
      expect(asset.headers["cache-control"]).toContain("immutable");

      for (const deepLink of [
        "/some/client/route",
        "/missing.png",
        "/nested",
      ]) {
        const fallback = await request(`${base}${deepLink}`);
        expect(fallback.statusCode).toBe(200);
        expect(fallback.body).toContain("SPA-HOME");
      }

      // Preview's Accept gate and favicon exception, carried by the manifest.
      const jsonMiss = await request(`${base}/some/client/route`, {
        headers: { accept: "application/json" },
      });
      expect(jsonMiss.statusCode).toBe(404);
      const cssMiss = await request(`${base}/missing.css`, {
        headers: { accept: "text/css" },
      });
      expect(cssMiss.statusCode).toBe(404);
      expect((await request(`${base}/favicon.ico`)).statusCode).toBe(404);
      const htmlMiss = await request(`${base}/some/client/route`, {
        headers: { accept: "text/html" },
      });
      expect(htmlMiss.statusCode).toBe(200);

      // The `amplify({ headers })` rules: the headers route applies to every
      // response, including the SPA fallback's deep links, and the
      // cacheControl rule replaces one file's policy without touching its
      // neighbors.
      expect(home.headers["content-security-policy"]).toBe(
        "frame-ancestors 'none'",
      );
      expect(htmlMiss.headers["content-security-policy"]).toBe(
        "frame-ancestors 'none'",
      );
      expect(asset.headers["content-security-policy"]).toBe(
        "frame-ancestors 'none'",
      );
      const runtimeConfig = await request(`${base}/runtime-config.json`);
      expect(runtimeConfig.statusCode).toBe(200);
      expect(runtimeConfig.headers["cache-control"]).toBe("no-store");
      expect(robots.headers["cache-control"]).toBe(
        "public, max-age=0, s-maxage=3600",
      );
    }, 300_000);
  });

  describe("mpa-app", () => {
    it("serves clean URLs and 404s unknown paths", async () => {
      const emulator = await buildAndServe("mpa-app");
      const base = emulator.baseUrl;

      expect((await request(`${base}/`)).body).toContain("MPA-HOME");
      expect((await request(`${base}/about.html`)).body).toContain("MPA-ABOUT");
      const about = await request(`${base}/about`);
      expect(about.body).toContain("MPA-ABOUT");
      expect((await request(`${base}/docs/`)).body).toContain("MPA-DOCS");

      expect((await request(`${base}/about/`)).statusCode).toBe(404);
      expect((await request(`${base}/missing`)).statusCode).toBe(404);

      // Directory URLs carry preview's Accept gate. The blocker rewrite keeps
      // the origin's native directory index from serving on fallthrough.
      const docsJson = await request(`${base}/docs/`, {
        headers: { accept: "application/json" },
      });
      expect(docsJson.statusCode).toBe(404);
      const rootJson = await request(`${base}/`, {
        headers: { accept: "application/json" },
      });
      expect(rootJson.statusCode).toBe(404);
    }, 300_000);
  });

  describe("fullstack-app", () => {
    it("routes the declared prefixes to compute and everything else to the site", async () => {
      const emulator = await buildAndServe("fullstack-app");
      const base = emulator.baseUrl;

      const api = await request(`${base}/api/hello`);
      expect(api.statusCode).toBe(200);
      expect(api.body).toContain('"api":true');

      const home = await request(`${base}/`);
      expect(home.statusCode).toBe(200);
      expect(home.body).toContain("FULLSTACK-HOME");

      const deepLink = await request(`${base}/client/route`);
      expect(deepLink.statusCode).toBe(200);
      expect(deepLink.body).toContain("FULLSTACK-HOME");
    }, 300_000);
  });

  describe("base-app", () => {
    it("serves under the base path and redirects the bare root", async () => {
      const emulator = await buildAndServe("base-app");
      const base = emulator.baseUrl;

      const root = await request(`${base}/`);
      expect(root.statusCode).toBe(302);
      expect(root.headers["location"]).toBe("/sub/");

      const entry = await request(`${base}/index.html`);
      expect(entry.statusCode).toBe(302);
      expect(entry.headers["location"]).toBe("/sub/");

      expect((await request(`${base}/sub/`)).body).toContain("BASE-HOME");
      const deep = await request(`${base}/sub/client/route`);
      expect(deep.statusCode).toBe(200);
      expect(deep.body).toContain("BASE-HOME");

      expect((await request(`${base}/outside`)).statusCode).toBe(404);
    }, 300_000);
  });
});
