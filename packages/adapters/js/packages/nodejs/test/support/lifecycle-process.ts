import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { packageServer } from "../../src/index.js";
import { SIGTERM_GRACE_MS } from "./lifecycle-fixtures.js";

export const TEST_HOST = "127.0.0.1";
export const PACKAGE_TIMEOUT_MS = 60_000;
export const LAUNCH_TIMEOUT_MS = 45_000;
export const READY_TIMEOUT_MS = 20_000;

export interface PackagedFixture {
  readonly projectRoot: string;
  readonly computeDir: string;
}

export interface LauncherProcess {
  readonly child: ChildProcess;
  stderr(): string;
}

/**
 * Ports a worker may hand to a spawned server, disjoint from every other
 * vitest worker's slice. Binding port 0 and releasing it does not work here:
 * the port is free again before the child process listens, and a second
 * worker's probe can be given the same number in that window (observed as
 * one test's request being answered by another test's server). Each worker
 * instead walks its own range, so two workers can never pick the same port;
 * the bind check only guards against something else on the host, or a child
 * from an earlier test that has not finished exiting.
 *
 * The slices sit below Linux's default ephemeral range (32768+) so a client
 * socket cannot land on one either. 200 ports per worker is an order of
 * magnitude more than the suite uses; with the base at 10000 that admits 113
 * workers before the slices would reach the ephemeral floor, and freePort
 * refuses rather than silently crossing it.
 */
const PORT_RANGE_SIZE = 200;
const PORT_RANGE_BASE = 10000;
const EPHEMERAL_FLOOR = 32768;
const poolId = Number.parseInt(process.env.VITEST_POOL_ID ?? "1", 10);
const workerPortBase =
  PORT_RANGE_BASE + ((Number.isNaN(poolId) ? 1 : poolId) - 1) * PORT_RANGE_SIZE;
let nextPortOffset = 0;

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, TEST_HOST, () => probe.close(() => resolve(true)));
  });
}

export async function freePort(): Promise<number> {
  if (workerPortBase + PORT_RANGE_SIZE > EPHEMERAL_FLOOR) {
    throw new Error(
      `vitest worker ${poolId} would be assigned ports ${workerPortBase}-${workerPortBase + PORT_RANGE_SIZE - 1}, ` +
        `which reach the ephemeral range (${EPHEMERAL_FLOOR}+); lower maxWorkers or PORT_RANGE_SIZE`,
    );
  }
  for (let attempt = 0; attempt < PORT_RANGE_SIZE; attempt++) {
    const port = workerPortBase + nextPortOffset;
    nextPortOffset = (nextPortOffset + 1) % PORT_RANGE_SIZE;
    if (await canBind(port)) return port;
  }
  throw new Error(
    `no free port in ${workerPortBase}-${workerPortBase + PORT_RANGE_SIZE - 1}`,
  );
}

/**
 * Packages a project through the production `packageServer` path, so every test
 * runs against the real compute layout (ESM launcher at the compute root, the
 * customer application nested under `app/`) rather than a hand-built stand-in.
 *
 * The caller owns the returned directory and must pass it to `removeFixture`.
 */
export async function packageFixture(
  entry: string,
  source: string,
): Promise<PackagedFixture> {
  const projectRoot = mkdtempSync(join(tmpdir(), "amplify-launcher-qa-"));
  const entryPath = join(projectRoot, entry);
  mkdirSync(dirname(entryPath), { recursive: true });
  writeFileSync(entryPath, source, "utf8");
  writeFileSync(
    join(projectRoot, "package.json"),
    JSON.stringify({ name: "launcher-qa", type: "module", main: entry }),
    "utf8",
  );

  const outputDir = join(projectRoot, ".amplify");
  const result = await packageServer({ projectRoot, outputDir });
  if (result.classification !== "standalone-server") {
    rmSync(projectRoot, { recursive: true, force: true });
    throw new Error(
      `Fixture "${entry}" packaged as "${result.classification}" instead of standalone-server.`,
    );
  }

  return {
    projectRoot,
    computeDir: join(outputDir, "compute", "default"),
  };
}

export function removeFixture(fixture: PackagedFixture): void {
  rmSync(fixture.projectRoot, { recursive: true, force: true });
}

export function startLauncher(
  fixture: PackagedFixture,
  port: number,
): LauncherProcess {
  // Mirrors the emulator's spawn: test-runner env vars are stripped so nothing
  // downstream can branch on being inside a test process.
  const { VITEST, VITEST_POOL_ID, JEST_WORKER_ID, ...cleanEnv } = process.env;

  const child = spawn(process.execPath, ["index.js"], {
    cwd: fixture.computeDir,
    env: {
      ...cleanEnv,
      AWS_LAMBDA_HTTP_ENDPOINT: `${TEST_HOST}:${port}`,
      SHUTDOWN_GRACE_PERIOD_MS: String(SIGTERM_GRACE_MS),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderrText = "";
  child.stdout?.resume();
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrText += chunk;
  });

  return { child, stderr: () => stderrText };
}

export function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

/** Unconditional teardown: a leaked launcher holds its port for the whole run. */
export async function stopLauncher(
  launcher: LauncherProcess | undefined,
): Promise<void> {
  if (launcher === undefined || launcher.child.exitCode !== null) {
    return;
  }
  launcher.child.kill("SIGKILL");
  await waitForExit(launcher.child);
}
