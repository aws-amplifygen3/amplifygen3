import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { ComputeGenerator } from "../src/adapter/compute_generator";

/**
 * The app's error pages have to reach the compute as FILES.
 *
 * `src/pages/404.astro` builds to `404.html`, and Astro's docs leave serving it to
 * the host: "Most deploy services will find and use it." The runtime cannot render
 * that route instead — Astro strips the page function for prerendered routes in
 * the SSR bundle, so `app.render()` on `/404` throws `FailedToFindPageMapSSR` and
 * yields a bare 404. Verified end to end: before this, `/missing` on a real
 * deployment returned a 9-byte `Not Found`; after, the app's own page with a 404.
 */
describe("ComputeGenerator error page copy", () => {
  let appRoot: string;
  let outputDir: string;

  beforeEach(async () => {
    appRoot = await fs.mkdtemp(path.join(os.tmpdir(), "astro-errpages-"));
    outputDir = path.join(appRoot, ".amplify");
    // A minimal server build: enough for generateCompute to reach the copy step.
    await fs.ensureDir(path.join(appRoot, "dist", "server"));
    await fs.writeFile(
      path.join(appRoot, "dist", "server", "entry.mjs"),
      "export const handler = () => new Response('ok');\n",
    );
  });

  afterEach(async () => {
    await fs.remove(appRoot);
  });

  async function generate(): Promise<string> {
    const generator = new ComputeGenerator(appRoot, outputDir, "default");
    await generator.generateCompute({
      buildMode: "hybrid",
      pages: {},
      ssrRoutes: {
        "/": {
          path: "/",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      } as any,
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.17.3",
      basePath: "",
    });
    return path.join(outputDir, "compute", "default");
  }

  it("copies 404.html and 500.html from the server-layout client dir", async () => {
    // Under `buildOutput: "server"` prerendered HTML lands in dist/client/.
    const clientDir = path.join(appRoot, "dist", "client");
    await fs.ensureDir(clientDir);
    await fs.writeFile(
      path.join(clientDir, "404.html"),
      "<h1>branded 404</h1>",
    );
    await fs.writeFile(
      path.join(clientDir, "500.html"),
      "<h1>branded 500</h1>",
    );

    const computeDir = await generate();

    expect(await fs.readFile(path.join(computeDir, "404.html"), "utf-8")).toBe(
      "<h1>branded 404</h1>",
    );
    expect(await fs.readFile(path.join(computeDir, "500.html"), "utf-8")).toBe(
      "<h1>branded 500</h1>",
    );
  });

  it("falls back to the dist root, where a plain static build leaves them", async () => {
    await fs.writeFile(
      path.join(appRoot, "dist", "404.html"),
      "<h1>root 404</h1>",
    );

    const computeDir = await generate();

    expect(await fs.readFile(path.join(computeDir, "404.html"), "utf-8")).toBe(
      "<h1>root 404</h1>",
    );
  });

  it("says nothing and copies nothing when the app defines no error pages", async () => {
    // Most apps have none; the runtime then answers with a bare 404.
    const computeDir = await generate();

    expect(await fs.pathExists(path.join(computeDir, "404.html"))).toBe(false);
    expect(await fs.pathExists(path.join(computeDir, "500.html"))).toBe(false);
  });
});
