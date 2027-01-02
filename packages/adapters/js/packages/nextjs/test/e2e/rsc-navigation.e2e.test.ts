/**
 * App Router client navigation to a fully static page, through the emulator.
 *
 * The Next client fetches the page URL itself with `RSC: 1` (and, for a
 * prefetch, `Next-Router-Prefetch: 1` plus `Next-Router-Segment-Prefetch`). It
 * only accepts a `text/x-component` answer; HTML makes it fall back to a full
 * page load, and a segment without `x-nextjs-postponed: 2` is discarded. These
 * tests build the static-app fixture with the real adapter lifecycle
 * (`adapterPath`) and check each request shape against the files the build
 * wrote to the static output.
 */
import { execSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "fs-extra";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startEmulator, request } from "../../../../test-utils/e2e";
import type { RunningEmulator } from "../../../../test-utils/e2e";
import { nextBuildCommand } from "../helpers/scaffold-fixture";

const fixturePath = path.join(__dirname, "..", "fixtures", "static-app");
const bundledAdapterPath = path.resolve(
  __dirname,
  "..",
  "..",
  "dist",
  "bundle",
  "adapter.mjs",
);
const emulatorPath = path.resolve(
  __dirname,
  "../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const STEP_TIMEOUT_MS = 240_000;

const RSC = { rsc: "1" };
const segmentPrefetch = (key: string) => ({
  rsc: "1",
  "next-router-prefetch": "1",
  "next-router-segment-prefetch": key,
});

describe.skipIf(!process.env.TEST_E2E)(
  "static-app: RSC navigation through the emulator",
  () => {
    let appDir: string;
    let staticDir: string;
    let emulator: RunningEmulator;

    const staticFile = (rel: string) =>
      fs.readFileSync(path.join(staticDir, rel), "utf8");
    const get = (
      urlPath: string,
      headers: Record<string, string> = {},
      method = "GET",
    ) => request(`${emulator.baseUrl}${urlPath}`, { method, headers });

    beforeAll(async () => {
      appDir = await fs.mkdtemp(path.join(os.tmpdir(), "rsc-navigation-"));
      await fs.copy(fixturePath, appDir);
      await fs.writeFile(
        path.join(appDir, "next.config.js"),
        `module.exports = {
  output: "standalone",
  generateBuildId: () => "build-id",
  outputFileTracingRoot: __dirname,
  adapterPath: ${JSON.stringify(bundledAdapterPath)},
};
`,
      );
      execSync("npm install --no-audit --no-fund", {
        cwd: appDir,
        stdio: "pipe",
        timeout: STEP_TIMEOUT_MS,
      });
      execSync(nextBuildCommand(), {
        cwd: appDir,
        stdio: "pipe",
        timeout: STEP_TIMEOUT_MS,
      });
      const outputDir = path.join(appDir, ".amplify");
      staticDir = path.join(outputDir, "static");
      emulator = await startEmulator({
        emulatorPath,
        outputDir,
        cwd: appDir,
        logPrefix: "rsc-navigation",
      });
      // startEmulator waits for `GET /`, which static answers; wait for the
      // compute too before a test needs it.
      const deadline = Date.now() + 60_000;
      while ((await get("/about", {}, "POST")).statusCode === 502) {
        if (Date.now() > deadline) throw new Error("compute did not start");
        await new Promise((r) => setTimeout(r, 500));
      }
    }, STEP_TIMEOUT_MS * 2);

    afterAll(async () => {
      await emulator?.stop();
      if (appDir) await fs.remove(appDir);
    });

    it("serves the HTML document to a plain GET", async () => {
      const res = await get("/about");
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toMatch(/^text\/html/);
      expect(res.body).toBe(staticFile("about.html"));
      expect(res.headers.vary).toContain("next-router-segment-prefetch");
    });

    it.each(["GET", "HEAD"])(
      "serves the page's flight payload to an RSC %s",
      async (method) => {
        const res = await get("/about?_rsc=nav", RSC, method);
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toBe("text/x-component");
        expect(res.headers["cache-control"]).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(res.headers.vary).toContain("rsc");
        expect(res.headers["x-nextjs-stale-time"]).toBeDefined();
        expect(res.body).toBe(
          method === "HEAD" ? "" : staticFile("about.rsc.html"),
        );
      },
    );

    it("serves the root page's flight payload", async () => {
      const res = await get("/?_rsc=root", RSC);
      expect(res.headers["content-type"]).toBe("text/x-component");
      expect(res.body).toBe(staticFile("index.rsc.html"));
    });

    it("serves a prerendered segment to a segment prefetch", async () => {
      const res = await get("/about?_rsc=tree", segmentPrefetch("/_tree"));
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/x-component");
      expect(res.headers["x-nextjs-postponed"]).toBe("2");
      expect(res.body).toBe(
        staticFile("about.segments/_tree.segment.rsc.html"),
      );
    });

    it("sends a segment the build did not prerender to the compute", async () => {
      const headers = segmentPrefetch("/_none");
      // Next checks the `_rsc` cache-busting value against the request
      // headers and redirects to the right one; the static rules never do.
      const first = await get("/about?_rsc=other", headers);
      expect(first.statusCode).toBe(307);
      const location = new URL(first.headers.location!, emulator.baseUrl);
      const res = await get(`${location.pathname}${location.search}`, headers);
      // Next answers a segment it has no entry for with an empty 404, which
      // the client treats as a miss.
      expect(res.statusCode).toBe(404);
      expect(res.headers["x-nextjs-postponed"]).toBe("2");
      expect(res.body).toBe("");
    });

    it("serves the full payload when the segment header comes without a prefetch", async () => {
      const res = await get("/about?_rsc=stray", {
        rsc: "1",
        "next-router-segment-prefetch": "/_tree",
      });
      expect(res.headers["content-type"]).toBe("text/x-component");
      expect(res.body).toBe(staticFile("about.rsc.html"));
    });
  },
);
