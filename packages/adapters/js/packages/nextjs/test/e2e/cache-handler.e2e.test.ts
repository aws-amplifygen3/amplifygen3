/**
 * Runtime E2E tests for the Amplify cache handler integration (Next.js >= 16.2).
 *
 * Builds a Next.js ISR fixture app through the real adapter pipeline
 * (`npm install` -> `npx next build` + adapter `onBuildComplete`), serves the
 * produced `.amplify` output through the hosting emulator, and asserts the
 * HTTP responses observable from the injected cache handler:
 *
 *   - ISR page responses include `x-amplify-cache-tags` (sanitized tags) and
 *     `Cache-Control` with `s-maxage` + `stale-while-revalidate`.
 *   - Fully static and fully dynamic page responses do NOT include
 *     `x-amplify-cache-tags`, and dynamic responses are not given the ISR
 *     `Cache-Control` directives.
 *   - The presence of `x-amplify-cache-tags` on ISR responses is treated as
 *     confirmation that the configured Cache_Handler is invoked at runtime and
 *     that the in-memory cache is disabled (the edge cache is the source of truth).
 *
 * Gate: TEST_E2E=true. The suite is doubly gated — the vitest config only
 * includes `test/e2e/**` when TEST_E2E=true, and `describe.skipIf` ensures the
 * suite skips cleanly if the file is ever collected otherwise — so the default
 * `vitest run` is unaffected.
 *
 * Mirrors `packages/nextjs/test/e2e/pipeline.test.ts` (TestPipelineRunner,
 * nextjsAdapterFrameworkConfig, emulator path) and the OpenNext analogue
 * `packages/nextjs/test/opennext/e2e/isr-cache-handler.e2e.test.ts` (emulator
 * lifecycle, header-capturing httpGet, ISR vs static vs dynamic assertions).
 *
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  TestPipelineRunner,
  type PipelineConfig,
} from "../../../../test-utils/e2e";
import { nextjsAdapterFrameworkConfig } from "../framework-config";
import { CACHE_HANDLER_FILENAME } from "../../src/cache-handler-config.js";
import { ISR_FALLBACK_HEADER } from "../../src/runtime/isr-fallback.js";

const fixtureBasePath = path.join(__dirname, "..", "fixtures");
const fixturePath = path.join(fixtureBasePath, "isr-app");
const emulatorPath = path.resolve(
  __dirname,
  "../../../../packages/deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const pipelineConfig: PipelineConfig = {
  fixtureBasePath,
  buildTimeoutMs: 180_000,
  emulatorTimeoutMs: 30_000,
  emulatorPath,
  frameworkConfig: nextjsAdapterFrameworkConfig,
};

const runner = new TestPipelineRunner(pipelineConfig);

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number } | null;
      if (!addr) return reject(new Error("no address"));
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.once("error", reject);
  });
}

interface HttpResponseWithHeaders {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpGet(
  url: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<HttpResponseWithHeaders> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on("end", () =>
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body,
        }),
      );
    });
    req.on("error", reject);
    req.setTimeout(10_000, () => {
      req.destroy();
      reject(new Error("HTTP request timed out"));
    });
  });
}

function waitForHealthy(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() - start > timeoutMs) {
        reject(
          new Error(`Server did not become healthy within ${timeoutMs}ms`),
        );
        return;
      }
      const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        if (res.statusCode !== undefined && res.statusCode < 500) {
          resolve();
        } else {
          setTimeout(poll, 500);
        }
      });
      req.on("error", () => setTimeout(poll, 500));
      req.setTimeout(2000, () => {
        req.destroy();
        setTimeout(poll, 500);
      });
    };
    poll();
  });
}

function findFilesRecursive(dir: string, filename: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findFilesRecursive(fullPath, filename));
    } else if (entry.name === filename) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Extracts the inlined `const nextConfig = {...}` object literal from a
 * generated server.cjs by brace-counting (respecting string literals), then
 * JSON.parses it. The real Next.js standalone server.js declares the config
 * without a trailing `;` and with nested objects, so a non-greedy regex cannot
 * locate it reliably — this mirrors how the adapter's `patchInlinedConfig`
 * locates the literal.
 */
function extractInlinedNextConfig(source: string): Record<string, any> {
  const declMatch = source.match(/const\s+nextConfig\s*=\s*/);
  if (!declMatch || declMatch.index === undefined) {
    throw new Error(
      "server.cjs does not contain an inlined nextConfig literal",
    );
  }
  const start = source.indexOf("{", declMatch.index + declMatch[0].length);
  if (start === -1) {
    throw new Error("inlined nextConfig is not an object literal");
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) {
        return JSON.parse(source.slice(start, i + 1));
      }
    }
  }
  throw new Error("could not find the end of the inlined nextConfig literal");
}

/**
 * The `_rsc` value Next expects for a plain `rsc: 1` request (no prefetch or
 * router-state headers); a mismatch is redirected. Computed with the fixture's
 * own Next.js so the test follows its hashing.
 */
async function rscCacheBustingParam(): Promise<string> {
  const modulePath = path.join(
    fixturePath,
    "node_modules",
    "next",
    "dist",
    "shared",
    "lib",
    "router",
    "utils",
    "cache-busting-search-param.js",
  );
  const { computeCacheBustingSearchParam } = require(modulePath);
  return await computeCacheBustingSearchParam(
    undefined,
    undefined,
    undefined,
    undefined,
  );
}

describe.skipIf(!process.env.TEST_E2E)(
  "Next.js >=16.2 Cache Handler E2E Tests",
  () => {
    let emulatorProcess: ChildProcess | undefined;
    let port: number;

    beforeAll(async () => {
      expect(fs.existsSync(fixturePath)).toBe(true);

      // Install deps (npm install) — mirrors pipeline.test.ts runBuild.
      const buildResult = await runner.runBuild(fixturePath);
      expect(buildResult.passed, `Install failed: ${buildResult.error}`).toBe(
        true,
      );

      // `npx next build` + adapter onBuildComplete -> produces .amplify output.
      const transformResult = await runner.runTransform(
        fixturePath,
        path.join(fixturePath, ".amplify"),
      );
      expect(
        transformResult.passed,
        `Transform failed: ${transformResult.error}`,
      ).toBe(true);

      port = await findFreePort();
      const outputDir = path.join(fixturePath, ".amplify");

      emulatorProcess = spawn(
        "node",
        [emulatorPath, "--output-dir", outputDir, "--port", String(port)],
        {
          cwd: fixturePath,
          stdio: "pipe",
        },
      );

      emulatorProcess.stderr?.on("data", (data: Buffer) => {
        const msg = data.toString().trim();
        if (msg) console.error(`[cache-handler-e2e emulator] ${msg}`);
      });

      await waitForHealthy(port, 30_000);
    }, 300_000);

    afterAll(async () => {
      if (emulatorProcess && !emulatorProcess.killed) {
        emulatorProcess.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          emulatorProcess!.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      await runner.cleanup(fixturePath, "");
    });

    describe("ISR page responses (Req 14.1, 14.2, 14.4, 14.5)", () => {
      it("serves the ISR page successfully", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/isr`);
        expect(res.statusCode).toBeLessThan(500);
        expect(res.body).toContain("ISR Page");
      });

      it("includes x-amplify-cache-tags emitted by the injected cache handler (Req 14.2, 14.5)", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/isr`);
        expect(res.statusCode).toBeLessThan(500);

        const cacheTags = res.headers["x-amplify-cache-tags"];
        expect(
          cacheTags,
          "ISR page should include x-amplify-cache-tags (confirms the inlined " +
            "server.cjs config patch is effective, the configured Cache_Handler " +
            "set() runs at runtime, and the in-memory cache is disabled)",
        ).toBeDefined();
        expect(typeof cacheTags).toBe("string");

        const tags = (cacheTags as string).split(",");
        expect(tags.length).toBeGreaterThan(0);

        // Every emitted tag must respect the Amplify Cache_Tag_Pattern (sanitized
        // values) — no surrounding spaces, only allowed characters.
        const allowed = /^[a-zA-Z0-9_.:=~/+@!$&()*-]+$/;
        for (const tag of tags) {
          expect(tag).toBe(tag.trim());
          expect(tag).toMatch(allowed);
        }

        // The fixture tags its ISR cache read with "isr-page"/"isr-content";
        // at least one customer tag should survive sanitization and be emitted.
        const hasCustomerTag = tags.some((t) => t.startsWith("isr-"));
        expect(
          hasCustomerTag,
          `expected a customer "isr-" tag among emitted tags: ${cacheTags}`,
        ).toBe(true);
      });

      it("includes Cache-Control with s-maxage and stale-while-revalidate (Req 14.4)", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/isr`);
        expect(res.statusCode).toBeLessThan(500);

        const cacheControl = res.headers["cache-control"];
        expect(
          cacheControl,
          "ISR page should include a Cache-Control header",
        ).toBeDefined();
        expect(cacheControl).toMatch(/s-maxage/);
        expect(cacheControl).toMatch(/stale-while-revalidate/);
      });
    });

    describe("ISR render failure falls back to the build-time page (issue #153)", () => {
      // app/isr-throws renders at build time and throws at runtime, so every
      // request is an edge miss whose render fails. On origin/main this
      // answered 500 with no fallback.
      it("serves the build-time page with 200 instead of a 500", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/isr-throws`);
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain("ISR Throws Page");
        expect(res.body).toContain("Rendered at build time.");
        expect(res.headers[ISR_FALLBACK_HEADER]).toBe("build");
      });

      it("carries the App Router purge tags so revalidatePath can purge the edge copy", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/isr-throws`);
        expect(res.statusCode).toBe(200);
        const tags = String(res.headers["x-amplify-cache-tags"] ?? "").split(
          ",",
        );
        expect(tags).toContain("_N_T_/isr-throws");
        expect(tags).toContain("_N_T_/isr-throws/page");
      });

      it("caps the fallback copy's edge lifetime at 30 seconds", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/isr-throws`);
        expect(res.statusCode).toBe(200);
        // revalidate is 60; the fallback is clamped like Next's own retained
        // entry after a failed regeneration (3 to 30 s).
        expect(res.headers["cache-control"]).toMatch(/s-maxage=30\b/);
        expect(res.headers["cache-control"]).toMatch(/stale-while-revalidate/);
      });

      it("answers every concurrent request with the fallback", async () => {
        const responses = await Promise.all(
          Array.from({ length: 12 }, () =>
            httpGet(`http://127.0.0.1:${port}/isr-throws`),
          ),
        );
        expect(responses.map((r) => r.statusCode)).toEqual(Array(12).fill(200));
      });

      it("serves the build-time RSC payload to client navigations", async () => {
        const res = await httpGet(
          `http://127.0.0.1:${port}/isr-throws?_rsc=${await rscCacheBustingParam()}`,
          { rsc: "1" },
        );
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toMatch(/text\/x-component/);
        expect(res.headers[ISR_FALLBACK_HEADER]).toBe("build");
      });

      it("leaves a healthy ISR render untouched", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/isr`);
        expect(res.statusCode).toBe(200);
        expect(res.headers[ISR_FALLBACK_HEADER]).toBeUndefined();
      });

      it("passes a dynamic page's 500 through", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/dynamic-throws`);
        expect(res.statusCode).toBe(500);
        expect(res.headers[ISR_FALLBACK_HEADER]).toBeUndefined();
      });
    });

    describe("Static page responses (Req 14.3, 14.4)", () => {
      it("does NOT include x-amplify-cache-tags (Req 14.3)", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/`);
        expect(res.statusCode).toBeLessThan(500);
        expect(
          res.headers["x-amplify-cache-tags"],
          "Fully static page should NOT include x-amplify-cache-tags",
        ).toBeUndefined();
      });

      it("does NOT have ISR-specific Cache-Control directives (Req 14.4)", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/`);
        expect(res.statusCode).toBeLessThan(500);
        const cacheControl = res.headers["cache-control"] ?? "";
        expect(cacheControl).not.toMatch(/stale-while-revalidate/);
      });
    });

    describe("Dynamic page responses (Req 14.3, 14.4)", () => {
      it("does NOT include x-amplify-cache-tags (Req 14.3)", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/dynamic`);
        expect(res.statusCode).toBeLessThan(500);
        expect(
          res.headers["x-amplify-cache-tags"],
          "Fully dynamic page should NOT include x-amplify-cache-tags",
        ).toBeUndefined();
      });

      it("does NOT have ISR Cache-Control directives injected (Req 14.4)", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/dynamic`);
        expect(res.statusCode).toBeLessThan(500);
        const cacheControl = res.headers["cache-control"] ?? "";
        expect(cacheControl).not.toMatch(/s-maxage/);
        expect(cacheControl).not.toMatch(/stale-while-revalidate/);
      });

      it("does NOT leak the raw x-next-cache-tags header (Req 14.3)", async () => {
        const res = await httpGet(`http://127.0.0.1:${port}/dynamic`);
        expect(res.statusCode).toBeLessThan(500);
        expect(res.headers["x-next-cache-tags"]).toBeUndefined();
      });
    });

    describe("In-memory cache disabled (Req 14.5)", () => {
      it("bundles the Amplify cache handler into the compute output", () => {
        const computeDir = path.join(
          fixturePath,
          ".amplify",
          "compute",
          "default",
        );
        const handlers = findFilesRecursive(computeDir, CACHE_HANDLER_FILENAME);
        expect(
          handlers.length,
          `${CACHE_HANDLER_FILENAME} should be bundled in the compute output`,
        ).toBeGreaterThan(0);
      });

      it("patches the inlined server.cjs config with cacheMaxMemorySize 0", () => {
        const computeDir = path.join(
          fixturePath,
          ".amplify",
          "compute",
          "default",
        );
        const serverFiles = findFilesRecursive(computeDir, "server.cjs");
        expect(
          serverFiles.length,
          "server.cjs should exist in the compute output",
        ).toBeGreaterThan(0);

        const source = fs.readFileSync(serverFiles[0], "utf-8");
        const inlined = extractInlinedNextConfig(source);
        expect(inlined.cacheMaxMemorySize).toBe(0);
        expect(typeof inlined.cacheHandler).toBe("string");
        expect(inlined.cacheHandler).toContain(CACHE_HANDLER_FILENAME);
      });
    });

    describe("Next.js cacheHandler revalidateTag(tags, durations) contract (Req 6.8)", () => {
      // The `durations` second argument (carrying `{ expire?: number }` from the
      // resolved cacheLife profile) that our handler reads to populate
      // StartCacheRevalidation's optional ExpirationPeriodSeconds is an INTERNAL Next.js cache
      // handler contract — it is not in the public cacheHandler API reference.
      // This guard fails the e2e build if a future Next.js (>= 16.2) install
      // drops or renames that argument, so the ExpirationPeriodSeconds wiring can never
      // silently regress against the version the fixture actually builds with.
      function findInstalledNextTypeDecls(filename: string): string[] {
        const computeDir = path.join(
          fixturePath,
          ".amplify",
          "compute",
          "default",
        );
        const fromCompute = findFilesRecursive(computeDir, filename).filter(
          (p) => p.includes(`${path.sep}next${path.sep}`),
        );
        if (fromCompute.length > 0) return fromCompute;
        // Fall back to the app's own node_modules (where `npx next build` ran).
        const appModules = path.join(fixturePath, "node_modules", "next");
        return findFilesRecursive(appModules, filename);
      }

      it("declares the durations argument on IncrementalCache.revalidateTag", () => {
        const decls = findInstalledNextTypeDecls("index.d.ts").filter((p) =>
          p.includes(
            path.join("server", "lib", "incremental-cache", "index.d.ts"),
          ),
        );
        expect(
          decls.length,
          "could not locate next incremental-cache/index.d.ts in the build output",
        ).toBeGreaterThan(0);

        const source = fs.readFileSync(decls[0], "utf-8");
        // Matches: revalidateTag(tags: string | string[], durations?: { ... expire?: number ... })
        expect(
          /revalidateTag\(\s*tags[\s\S]*?durations\?[\s\S]*?expire\?:\s*number/.test(
            source,
          ),
          `incremental-cache revalidateTag signature no longer declares "durations?: { expire?: number }". ` +
            `The ExpirationPeriodSeconds wiring in amplify-cache-handler.cjs depends on this internal contract. ` +
            `Signature found:\n${source
              .split("\n")
              .filter((l) => l.includes("revalidateTag"))
              .join("\n")}`,
        ).toBe(true);
      });
    });
  },
);
