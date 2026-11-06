/**
 * Proves BOTH Next 16.3 bundler paths produce a compute bundle that actually
 * BOOTS and SERVES, not merely one whose files exist on disk.
 *
 * `turbopack-closure.e2e.test.ts` asserts the server closure is present; this
 * suite spawns the assembled `server.cjs` and drives real HTTP through it,
 * because presence on disk is a weaker claim than executability: a regression
 * shipped a bundle whose file layout looked plausible and which died in Lambda
 * with "Cannot find module /var/task/node_modules/next/dist/server/next.js".
 * Three routes are requested rather than one — `/` alone is a prerendered shell
 * that can be served without the Next server closure ever being exercised,
 * while `/api/hello` (node runtime route handler) and `/blog/test` (dynamic ISR
 * segment) force the closure and the cache handler to run.
 *
 * Both variants build the SAME fixture in SEPARATE temp copies, so neither run
 * can observe the other's `.next` / `.amplify`. Bundle bytes are deliberately NOT
 * compared: Turbopack and webpack legitimately emit different asset graphs (27
 * static assets vs 16, a 1994-file vs 1987-file server trace), and asserting
 * equality would encode a falsehood.
 *
 * Like its Todo 12 / 13 siblings this drives the REAL adapter lifecycle
 * (`adapterPath` in next.config.js, so Next itself calls `onBuildComplete`),
 * which is what makes the tracer-arm assertion meaningful. Next creates its
 * `buildTracesPromise` only when the bundler is not Turbopack, and invokes the
 * adapter hook before its own trace collection, so the two bundlers reach the
 * adapter in genuinely different states: on Turbopack `next-server.js.nft.json`
 * is absent and the adapter's own tracer must compute it, while on webpack the
 * native trace is already complete and the adapter must accept it untouched.
 * Asserting that split is what keeps the tracer honest — a tracer that ran on
 * every build would silently clobber Next's own richer trace, and one that ran
 * on neither would reproduce the original defect.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "fs-extra";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { nextBuildCommand, type Bundler } from "../helpers/scaffold-fixture";

const fixturePath = path.join(__dirname, "..", "fixtures", "turbopack-app");
const bundledAdapterPath = path.resolve(
  __dirname,
  "..",
  "..",
  "dist",
  "bundle",
  "adapter.mjs",
);

const STEP_TIMEOUT_MS = 240_000;
const BOOT_TIMEOUT_MS = 90_000;
const BOOT_FAILURE_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const KILL_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 300;
const PORT_RELEASE_MS = 500;

const PROBE_ROUTES = ["/", "/api/hello", "/blog/test"] as const;

const TRACER_COMPUTED = /Computed server trace: \d+ files/;
const TRACER_ACCEPTED = /Accepted native server trace/;

const MODULE_NOT_FOUND = /MODULE_NOT_FOUND|Cannot find module/;
const NEXT_SERVER_MODULE = /next[\\/]dist[\\/]server[\\/]next\.js/;

interface BundlerCase {
  bundler: Bundler;
  tracerInvoked: boolean;
}

/**
 * `tracerInvoked` is a property of the bundler's interaction with the adapter
 * hook, not a preference: Turbopack never produces a native server trace before
 * the hook runs, webpack always has.
 */
const BUNDLER_CASES: readonly BundlerCase[] = [
  { bundler: "turbopack", tracerInvoked: true },
  { bundler: "webpack", tracerInvoked: false },
];

function nextConfigWithAdapter(adapterPath: string): string {
  return `/** @type {import('next').NextConfig} */
module.exports = {
  output: "standalone",
  generateBuildId: () => "build-id",
  outputFileTracingRoot: __dirname,
  adapterPath: ${JSON.stringify(adapterPath)},
};
`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Binds port 0, reads what the kernel assigned, releases it. */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        probe.close();
        reject(new Error("could not determine a free port"));
        return;
      }
      const { port } = address;
      probe.close(() => resolve(port));
    });
  });
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

interface ProbeResponse {
  route: string;
  statusCode: number;
  contentType: string;
  body: string;
}

function httpGet(baseUrl: string, route: string): Promise<ProbeResponse> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}${route}`, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on("end", () =>
        resolve({
          route,
          statusCode: res.statusCode ?? 0,
          contentType: String(res.headers["content-type"] ?? ""),
          body,
        }),
      );
    });
    req.on("error", reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy();
      reject(new Error(`GET ${route} timed out`));
    });
  });
}

/** Mutable view of a spawned child's exit, so waits can fail fast. */
interface ChildExit {
  exited: boolean;
  detail: string;
}

/**
 * Polls until the child answers, rather than sleeping a fixed interval: a sleep
 * either flakes under load or pads every run. Bails out early when the child
 * dies, so a bundle that cannot boot fails with its own stderr instead of the
 * timeout.
 */
async function waitForListening(
  baseUrl: string,
  exit: ChildExit,
): Promise<void> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    if (exit.exited) {
      throw new Error(`server.cjs exited before listening: ${exit.detail}`);
    }
    if (Date.now() > deadline) {
      throw new Error(
        `server.cjs never answered within ${BOOT_TIMEOUT_MS}ms: ${exit.detail}`,
      );
    }
    try {
      await httpGet(baseUrl, "/");
      return;
    } catch {
      await delay(POLL_INTERVAL_MS);
    }
  }
}

interface ShutdownResult {
  childExited: boolean;
  portFreeAfterKill: boolean;
}

/**
 * SIGKILL rather than a graceful SIGTERM handshake: nothing here depends on an
 * orderly Next shutdown, and an unkillable server would wedge CI. Never throws,
 * so it is safe in a `finally`.
 */
async function shutdown(
  child: ChildProcess,
  port: number,
): Promise<ShutdownResult> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, KILL_TIMEOUT_MS);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  await delay(PORT_RELEASE_MS);
  return {
    childExited: child.exitCode !== null || child.signalCode !== null,
    portFreeAfterKill: await isPortFree(port),
  };
}

interface BootProbe extends ShutdownResult {
  responses: ProbeResponse[];
}

async function bootAndProbe(
  computeAppDir: string,
  routes: readonly string[],
): Promise<BootProbe> {
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const exit: ChildExit = { exited: false, detail: "" };
  let stderr = "";

  const child = spawn("node", [path.join(computeAppDir, "server.cjs")], {
    cwd: computeAppDir,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), HOSTNAME: "127.0.0.1" },
  });
  child.stdout?.resume();
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.once("exit", (code, signal) => {
    exit.exited = true;
    exit.detail = `code=${code} signal=${signal} stderr=${stderr.slice(-2000)}`;
  });

  const responses: ProbeResponse[] = [];
  let shutdownResult: ShutdownResult;
  try {
    await waitForListening(baseUrl, exit);
    for (const route of routes) {
      responses.push(await httpGet(baseUrl, route));
    }
  } finally {
    shutdownResult = await shutdown(child, port);
  }

  return { responses, ...shutdownResult };
}

interface ChildExitStatus {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

/** Resolves null when the child outlives the deadline instead of exiting. */
function waitForExit(child: ChildProcess): Promise<ChildExitStatus | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), BOOT_FAILURE_TIMEOUT_MS);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ exitCode: code, signal });
    });
  });
}

interface BootFailure extends ChildExitStatus, ShutdownResult {
  output: string;
}

async function bootExpectingFailure(
  computeAppDir: string,
): Promise<BootFailure> {
  const port = await findFreePort();
  let output = "";

  const child = spawn("node", [path.join(computeAppDir, "server.cjs")], {
    cwd: computeAppDir,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), HOSTNAME: "127.0.0.1" },
  });
  const collect = (chunk: Buffer): void => {
    output += chunk.toString();
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  let exited: ChildExitStatus | null = null;
  let shutdownResult: ShutdownResult;
  try {
    exited = await waitForExit(child);
  } finally {
    shutdownResult = await shutdown(child, port);
  }

  if (exited === null) {
    throw new Error(
      `server.cjs was still running after ${BOOT_FAILURE_TIMEOUT_MS}ms with ` +
        `the Next server closure deleted; it must fail to boot. ` +
        `Output: ${output.slice(-2000)}`,
    );
  }
  return { ...exited, output, ...shutdownResult };
}

/**
 * Deletes post-build, because `assertServerClosurePresent` fails the BUILD when
 * the closure is missing — so this boot failure is only reachable from a bundle
 * that built clean. Restoring in `finally` keeps the case order-independent.
 */
async function bootWithoutServerClosure(
  computeAppDir: string,
): Promise<BootFailure> {
  const nextServer = path.join(
    computeAppDir,
    "node_modules",
    "next",
    "dist",
    "server",
    "next.js",
  );
  const original = await fs.readFile(nextServer);
  try {
    await fs.remove(nextServer);
    return await bootExpectingFailure(computeAppDir);
  } finally {
    await fs.writeFile(nextServer, original);
  }
}

function run(command: string, appDir: string): string {
  const result = spawnSync(command, {
    cwd: appDir,
    shell: true,
    encoding: "utf-8",
    timeout: STEP_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(
      `\`${command}\` failed in ${appDir} (status=${result.status}): ${output.slice(-4000)}`,
    );
  }
  return output;
}

describe.skipIf(!process.env.TEST_E2E)(
  "turbopack-app: both bundlers boot and serve",
  () => {
    describe.each(BUNDLER_CASES)(
      "$bundler build",
      ({ bundler, tracerInvoked }) => {
        let appDir: string;
        let computeAppDir: string;
        let buildOutput: string;

        beforeAll(async () => {
          appDir = await fs.mkdtemp(
            path.join(os.tmpdir(), `dual-bundler-${bundler}-`),
          );
          await fs.copy(fixturePath, appDir);
          await fs.writeFile(
            path.join(appDir, "next.config.js"),
            nextConfigWithAdapter(bundledAdapterPath),
          );

          run("npm install --no-audit --no-fund", appDir);
          buildOutput = run(nextBuildCommand(bundler), appDir);

          computeAppDir = path.join(appDir, ".amplify", "compute", "default");
        }, STEP_TIMEOUT_MS * 2);

        afterAll(async () => {
          if (appDir) await fs.remove(appDir);
        });

        it("should bundle a non-empty next/dist/server/next.js", async () => {
          const nextServer = path.join(
            computeAppDir,
            "node_modules",
            "next",
            "dist",
            "server",
            "next.js",
          );

          expect(
            await fs.pathExists(nextServer),
            `Next server closure missing from the ${bundler} compute bundle: ${nextServer}`,
          ).toBe(true);

          const stat = await fs.stat(nextServer);
          expect(stat.isFile(), `${nextServer} is not a regular file`).toBe(
            true,
          );
          expect(stat.size, `${nextServer} is empty`).toBeGreaterThan(0);
        });

        it("should bundle next/dist/server/lib/start-server.js", async () => {
          const startServer = path.join(
            computeAppDir,
            "node_modules",
            "next",
            "dist",
            "server",
            "lib",
            "start-server.js",
          );

          expect(
            await fs.pathExists(startServer),
            `Standalone server entrypoint missing from the ${bundler} compute bundle: ${startServer}`,
          ).toBe(true);
        });

        it("should leave a non-empty next-server trace", async () => {
          const tracePath = path.join(
            appDir,
            ".next",
            "next-server.js.nft.json",
          );
          expect(await fs.pathExists(tracePath)).toBe(true);

          const trace = await fs.readJson(tracePath);
          expect(
            Array.isArray(trace.files) ? trace.files.length : -1,
            `${tracePath} carries no traced files, so the ${bundler} bundle was ` +
              "assembled from an empty trace (the empty-trace failure mode).",
          ).toBeGreaterThan(0);
        });

        it("should boot server.cjs and serve every route without a 5xx", async () => {
          const probe = await bootAndProbe(computeAppDir, PROBE_ROUTES);

          expect(probe.responses.map((res) => res.route)).toEqual([
            ...PROBE_ROUTES,
          ]);
          for (const res of probe.responses) {
            expect(
              res.statusCode,
              `${bundler}: GET ${res.route} returned ${res.statusCode} ` +
                `(body: ${res.body.slice(0, 300)})`,
            ).toBeLessThan(500);
          }

          expect(
            probe.childExited,
            `${bundler}: server.cjs survived shutdown, leaving an orphan process.`,
          ).toBe(true);
          expect(
            probe.portFreeAfterKill,
            `${bundler}: the probe port is still bound after shutdown.`,
          ).toBe(true);
        });

        it("should fail to boot with MODULE_NOT_FOUND once the server closure is deleted", async () => {
          const failure = await bootWithoutServerClosure(computeAppDir);

          expect(
            failure.exitCode,
            `${bundler}: server.cjs exited cleanly (code=${failure.exitCode} ` +
              "signal=" +
              `${failure.signal}) with next/dist/server/next.js deleted. A ` +
              "bundle missing the server closure must not boot, otherwise the " +
              "boot-time guard proves nothing. " +
              `Output: ${failure.output.slice(-1500)}`,
          ).not.toBe(0);

          expect(
            MODULE_NOT_FOUND.test(failure.output),
            `${bundler}: the boot failed without a module-resolution error, so ` +
              "this case no longer reproduces the original regression, whose Lambda died " +
              'with "Cannot find module .../next/dist/server/next.js". ' +
              `Output: ${failure.output.slice(-1500)}`,
          ).toBe(true);

          expect(
            NEXT_SERVER_MODULE.test(failure.output),
            `${bundler}: the module-not-found error does not name the deleted ` +
              `next server module. Output: ${failure.output.slice(-1500)}`,
          ).toBe(true);

          expect(
            failure.childExited,
            `${bundler}: the failed-boot child survived, leaving an orphan.`,
          ).toBe(true);
          expect(
            failure.portFreeAfterKill,
            `${bundler}: the probe port is still bound after a failed boot.`,
          ).toBe(true);
        });

        it(`should ${tracerInvoked ? "compute" : "accept"} the server trace`, () => {
          expect(
            TRACER_COMPUTED.test(buildOutput),
            `${bundler}: adapter ${tracerInvoked ? "did not compute" : "computed"} ` +
              "a server trace. Turbopack reaches the adapter hook with no native " +
              "trace and the adapter must compute one; webpack reaches it with a " +
              "complete native trace and the adapter must leave it alone.",
          ).toBe(tracerInvoked);

          expect(
            TRACER_ACCEPTED.test(buildOutput),
            `${bundler}: adapter ${tracerInvoked ? "accepted" : "did not accept"} ` +
              "a native server trace, which contradicts the trace state this " +
              "bundler presents at hook time.",
          ).toBe(!tracerInvoked);
        });
      },
    );
  },
);
