import { performance } from "node:perf_hooks";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  CHUNK_COUNT,
  EXPECTED_SSE_DATA,
  EXPECTED_STREAM_BODY,
  HEALTH_BODY,
  LATE_LISTEN_BODY,
  LATE_LISTEN_SERVER,
  LIFECYCLE_SERVER,
  MIN_PROGRESSIVE_SPAN_MS,
  MIN_READINESS_WAIT_MS,
} from "../../test/support/lifecycle-fixtures.js";
import {
  freePort,
  LAUNCH_TIMEOUT_MS,
  PACKAGE_TIMEOUT_MS,
  packageFixture,
  READY_TIMEOUT_MS,
  removeFixture,
  startLauncher,
  stopLauncher,
  type LauncherProcess,
  type PackagedFixture,
} from "../../test/support/lifecycle-process.js";
import {
  get,
  parseSseFrames,
  postJson,
  waitForReady,
  type StreamObservation,
} from "../../test/support/lifecycle-wire.js";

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
 * Starts a fixture on its own ephemeral port and records the process for
 * teardown before returning it, so no caller can leak a launcher by forgetting
 * to register it.
 */
async function startFixture(
  fixture: PackagedFixture,
): Promise<RunningLauncher> {
  const port = await freePort();
  const launcherProcess = startLauncher(fixture, port);
  launcher = launcherProcess;
  return { port, launcherProcess };
}

async function serveLifecycleFixture(): Promise<number> {
  const running = await startFixture(lifecycleFixture);
  await waitForReady(running.launcherProcess, running.port, HEALTH_BODY);
  return running.port;
}

describe("packaged launcher request and response fidelity", () => {
  it(
    "refuses connections until the customer server binds, then serves it",
    async () => {
      // Given a customer server that delays listen() well past process start
      const fixture = await packageFixture("server.mjs", LATE_LISTEN_SERVER);

      try {
        // When the launcher starts and the port is probed until it answers
        const startedAt = performance.now();
        const { port, launcherProcess } = await startFixture(fixture);

        const refusals: string[] = [];
        const deadline = startedAt + READY_TIMEOUT_MS;
        let response: StreamObservation | undefined;
        while (response === undefined) {
          try {
            response = await get(port, "/");
          } catch (err) {
            refusals.push((err as NodeJS.ErrnoException).code ?? "UNKNOWN");
            if (performance.now() >= deadline) {
              throw new Error(
                `Never became ready. codes=${refusals.join(",")}\nstderr:\n${launcherProcess.stderr()}`,
              );
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }
        const readyAfterMs = performance.now() - startedAt;

        // Then nothing answered before listen(): every earlier attempt was
        // refused outright rather than served by a launcher placeholder.
        expect(refusals.length).toBeGreaterThan(0);
        expect([...new Set(refusals)]).toEqual(["ECONNREFUSED"]);
        expect(readyAfterMs).toBeGreaterThanOrEqual(MIN_READINESS_WAIT_MS);
        expect(response.status).toBe(200);
        expect(response.body).toBe(LATE_LISTEN_BODY);
        expect(launcherProcess.child.exitCode).toBeNull();
      } finally {
        await stopLauncher(launcher);
        launcher = undefined;
        removeFixture(fixture);
      }
    },
    PACKAGE_TIMEOUT_MS,
  );

  it(
    "streams chunks progressively instead of buffering the whole body",
    async () => {
      // Given a running launcher whose /stream writes chunks with gaps
      const port = await serveLifecycleFixture();

      // When the full response is read, recording each chunk's arrival
      const response = await get(port, "/stream");

      // Then the body arrived in pieces spread over time, not in one write
      expect(response.status).toBe(200);
      expect(response.headers["transfer-encoding"]).toBe("chunked");
      expect(response.headers["content-length"]).toBeUndefined();
      expect(response.body).toBe(EXPECTED_STREAM_BODY);

      const first = response.chunks[0];
      const last = response.chunks[response.chunks.length - 1];
      expect(response.chunks.length).toBeGreaterThanOrEqual(CHUNK_COUNT);
      expect(last.atMs - first.atMs).toBeGreaterThanOrEqual(
        MIN_PROGRESSIVE_SPAN_MS,
      );
      expect(response.endedAtMs - first.atMs).toBeGreaterThanOrEqual(
        MIN_PROGRESSIVE_SPAN_MS,
      );
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "delivers SSE frames incrementally with text/event-stream preserved",
    async () => {
      // Given a running launcher exposing an /events SSE endpoint
      const port = await serveLifecycleFixture();

      // When the event stream is consumed
      const response = await get(port, "/events");

      // Then every frame arrived separately with the SSE headers intact
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe("text/event-stream");
      expect(response.headers["cache-control"]).toBe("no-cache");
      expect(response.headers["content-length"]).toBeUndefined();

      const frames = parseSseFrames(response.chunks);
      expect(frames.map((frame) => frame.data)).toEqual(EXPECTED_SSE_DATA);
      expect(
        frames[frames.length - 1].atMs - frames[0].atMs,
      ).toBeGreaterThanOrEqual(MIN_PROGRESSIVE_SPAN_MS);
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "passes method, query string, headers, and body bytes through unchanged",
    async () => {
      // Given a running launcher that echoes the request it observed
      const port = await serveLifecycleFixture();
      const body = JSON.stringify({ hello: "wörld", nested: [1, 2, 3] });

      // When a POST carries a query string, a custom header, and UTF-8 JSON
      const response = await postJson({
        port,
        path: "/echo?tenant=acme&q=a%20b&flag=1",
        body,
        headers: {
          "content-type": "application/json",
          "x-amplify-trace": "trace-42",
        },
      });

      // Then the application observed all of it byte for byte
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        method: "POST",
        url: "/echo?tenant=acme&q=a%20b&flag=1",
        query: "?tenant=acme&q=a%20b&flag=1",
        contentType: "application/json",
        traceHeader: "trace-42",
        bodyUtf8: body,
        bodyByteLength: Buffer.byteLength(body, "utf8"),
      });
    },
    LAUNCH_TIMEOUT_MS,
  );
});
