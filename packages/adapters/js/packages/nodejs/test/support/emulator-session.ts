import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { freePort, TEST_HOST } from "./lifecycle-process.js";
import { get } from "./lifecycle-wire.js";

const supportDir = path.dirname(fileURLToPath(import.meta.url));

const EMULATOR_SCRIPT = path.resolve(
  supportDir,
  "../../../deployment-manifest/dist/cjs/emulator/hosting-emulator.js",
);

const READY_TIMEOUT_MS = 45_000;
const READY_POLL_MS = 50;
const EXIT_TIMEOUT_MS = 10_000;
const PORT_FREE_TIMEOUT_MS = 10_000;

/**
 * Propagated to the compute children the emulator spawns. The emulator exits
 * immediately after signalling them, so a long grace period would leave
 * orphaned launchers running past the end of the test run.
 */
const COMPUTE_GRACE_MS = "500";

/** Status the emulator returns while a compute child is still starting. */
const BAD_GATEWAY = 502;

export interface EmulatorSessionOptions {
  readonly outputDir: string;
  /**
   * Path polled until it answers something other than 502. It must be a path
   * the compute serves, because the emulator's own listener is up before any
   * compute child is reachable.
   */
  readonly readyPath: string;
}

export interface EmulatorSession {
  readonly port: number;
  logs(): string;
  stop(): Promise<void>;
}

function assertEmulatorBuilt(): void {
  if (existsSync(EMULATOR_SCRIPT)) return;
  throw new Error(
    `hosting emulator build not found at ${EMULATOR_SCRIPT}. ` +
      "Run `npm run build -w packages/deployment-manifest` before the Node adapter E2E suites.",
  );
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, EXIT_TIMEOUT_MS);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function waitForPortFree(port: number): Promise<void> {
  const deadline = Date.now() + PORT_FREE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const probe = createServer();
      probe.once("error", () => {
        if (Date.now() >= deadline) {
          reject(new Error(`Emulator port ${port} was never released.`));
          return;
        }
        setTimeout(attempt, 100);
      });
      probe.once("listening", () => probe.close(() => resolve()));
      probe.listen(port, TEST_HOST);
    };
    attempt();
  });
}

async function waitForReady(
  session: EmulatorSession,
  child: ChildProcess,
  readyPath: string,
): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;

  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `hosting emulator exited before becoming ready.\nlogs:\n${session.logs()}`,
      );
    }

    let status: number | undefined;
    try {
      status = (await get(session.port, readyPath)).status;
    } catch {
      status = undefined;
    }

    if (status !== undefined && status !== BAD_GATEWAY) return;

    if (Date.now() >= deadline) {
      throw new Error(
        `hosting emulator never served ${readyPath} within ${READY_TIMEOUT_MS}ms ` +
          `(last status ${status ?? "connection refused"}).\nlogs:\n${session.logs()}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }
}

/**
 * Starts the built hosting emulator against an artifact directory on an ephemeral
 * port and waits until compute is genuinely reachable through it.
 *
 * The caller owns the returned session and must call `stop()`, including on the
 * failure path: a surviving emulator keeps its compute children alive for the
 * rest of the run.
 */
export async function startEmulatorSession(
  options: EmulatorSessionOptions,
): Promise<EmulatorSession> {
  assertEmulatorBuilt();

  const port = await freePort();
  const { VITEST, VITEST_POOL_ID, JEST_WORKER_ID, ...cleanEnv } = process.env;

  const child = spawn(
    process.execPath,
    [
      EMULATOR_SCRIPT,
      "--output-dir",
      options.outputDir,
      "--port",
      String(port),
    ],
    {
      cwd: options.outputDir,
      env: { ...cleanEnv, SHUTDOWN_GRACE_PERIOD_MS: COMPUTE_GRACE_MS },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let logText = "";
  const collect = (chunk: string) => {
    logText += chunk;
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", collect);
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", collect);

  let stopped = false;
  const session: EmulatorSession = {
    port,
    logs: () => logText,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await waitForExit(child);
      await waitForPortFree(port);
    },
  };

  try {
    await waitForReady(session, child, options.readyPath);
  } catch (err) {
    await session.stop();
    throw err;
  }

  return session;
}
