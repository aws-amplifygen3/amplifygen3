import { performance } from "node:perf_hooks";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  CHUNK_COUNT,
  EXPECTED_STREAM_BODY,
  HEALTH_BODY,
  LIFECYCLE_SERVER,
  SIGTERM_GRACE_MS,
} from "../../test/support/lifecycle-fixtures.js";
import {
  freePort,
  LAUNCH_TIMEOUT_MS,
  PACKAGE_TIMEOUT_MS,
  packageFixture,
  removeFixture,
  startLauncher,
  stopLauncher,
  waitForExit,
  type LauncherProcess,
  type PackagedFixture,
} from "../../test/support/lifecycle-process.js";
import {
  get,
  rawUpgrade,
  waitForReady,
} from "../../test/support/lifecycle-wire.js";

/**
 * Upper bound on how long SIGTERM may take. The launcher registers no server
 * with the runtime proxy's shutdown registry, so `gracefulShutdown` holds the
 * process for the entire grace period by design; the slack absorbs process
 * teardown without letting a genuine hang pass.
 */
const MAX_SHUTDOWN_MS = SIGTERM_GRACE_MS + 2_000;

interface RunningLauncher {
  readonly port: number;
  readonly launcherProcess: LauncherProcess;
}

let lifecycleFixture: PackagedFixture;
let launcher: LauncherProcess | undefined;

beforeAll(async () => {
  lifecycleFixture = await packageFixture("server.mjs", LIFECYCLE_SERVER);
}, PACKAGE_TIMEOUT_MS);

afterEach(async () => {
  await stopLauncher(launcher);
  launcher = undefined;
});

afterAll(() => {
  removeFixture(lifecycleFixture);
});

/**
 * Starts the fixture on its own ephemeral port and records the process for
 * teardown before returning it, so no caller can leak a launcher by forgetting
 * to register it.
 */
async function serveLifecycleFixture(): Promise<RunningLauncher> {
  const port = await freePort();
  const launcherProcess = startLauncher(lifecycleFixture, port);
  launcher = launcherProcess;
  await waitForReady(launcherProcess, port, HEALTH_BODY);
  return { port, launcherProcess };
}

describe("packaged launcher shutdown and protocol boundaries", () => {
  it(
    "completes an in-flight streaming response on SIGTERM and exits 0",
    async () => {
      // Given a running launcher able to stream a multi-chunk response
      const { port, launcherProcess } = await serveLifecycleFixture();
      const signalled = { atMs: 0 };

      // When SIGTERM arrives the moment the first chunk is observed, so the
      // request is provably in flight rather than assumed to be by a sleep
      const response = await get(port, "/stream", () => {
        signalled.atMs = performance.now();
        launcherProcess.child.kill("SIGTERM");
      });
      const exit = await waitForExit(launcherProcess.child);
      const exitedAtMs = performance.now();

      // Then the response finished intact and the process exited cleanly
      expect(response.status).toBe(200);
      expect(response.body).toBe(EXPECTED_STREAM_BODY);
      expect(response.chunks.length).toBeGreaterThanOrEqual(CHUNK_COUNT);
      // Chunks kept arriving after the signal, so the handler ran to completion
      // instead of the connection being cut at shutdown.
      expect(response.chunks[response.chunks.length - 1].atMs).toBeGreaterThan(
        signalled.atMs,
      );
      expect(exit).toEqual({ code: 0, signal: null });
      expect(response.endedAtMs).toBeLessThan(exitedAtMs);
      expect(exitedAtMs - signalled.atMs).toBeLessThan(MAX_SHUTDOWN_MS);
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "answers a WebSocket upgrade with a definitive non-101 status and stays healthy",
    async () => {
      // Given a running launcher fronting a plain HTTP server
      const { port, launcherProcess } = await serveLifecycleFixture();

      // When a real WebSocket handshake is written to a raw socket
      const upgrade = await rawUpgrade(port);

      // Then no upgrade was negotiated: a definite HTTP status came back with
      // none of the handshake headers a client would accept as success.
      expect(upgrade.statusLine).toMatch(/^HTTP\/1\.1 \d{3} /);
      expect(Number.isInteger(upgrade.statusCode)).toBe(true);
      expect(upgrade.statusCode).not.toBe(101);
      expect(upgrade.statusCode).toBeGreaterThanOrEqual(200);
      expect(upgrade.rawHead.toLowerCase()).not.toContain(
        "sec-websocket-accept",
      );
      expect(upgrade.rawHead.toLowerCase()).not.toContain("upgrade: websocket");

      // And the server kept serving ordinary traffic afterwards
      const health = await get(port, "/health");
      expect(health.status).toBe(200);
      expect(health.body).toBe(HEALTH_BODY);
      expect(launcherProcess.child.exitCode).toBeNull();
    },
    LAUNCH_TIMEOUT_MS,
  );
});
