import http from "node:http";
import { connect } from "node:net";
import { performance } from "node:perf_hooks";

import { TEST_HOST, READY_TIMEOUT_MS } from "./lifecycle-process.js";
import type { LauncherProcess } from "./lifecycle-process.js";

export interface ReceivedChunk {
  readonly text: string;
  readonly atMs: number;
}

export interface StreamObservation {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly chunks: readonly ReceivedChunk[];
  readonly body: string;
  readonly endedAtMs: number;
}

export interface UpgradeObservation {
  readonly statusLine: string;
  readonly statusCode: number;
  readonly rawHead: string;
}

export interface SseFrame {
  readonly data: string;
  readonly atMs: number;
}

export interface JsonPostRequest {
  readonly port: number;
  readonly path: string;
  readonly body: string;
  readonly headers: Record<string, string>;
}

/**
 * Records each chunk's arrival time as it is delivered. Timestamps come from the
 * monotonic clock inside the `data` handler, because a wall-clock delta measured
 * around the whole request cannot distinguish progressive delivery from a slow
 * buffered one.
 */
function collect(
  res: http.IncomingMessage,
  onFirstChunk?: () => void,
): Promise<StreamObservation> {
  return new Promise((resolve, reject) => {
    const chunks: ReceivedChunk[] = [];
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      chunks.push({ text: chunk, atMs: performance.now() });
      if (chunks.length === 1 && onFirstChunk !== undefined) onFirstChunk();
    });
    res.on("end", () =>
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        chunks,
        body: chunks.map((chunk) => chunk.text).join(""),
        endedAtMs: performance.now(),
      }),
    );
    res.on("error", reject);
  });
}

export function get(
  port: number,
  path: string,
  onFirstChunk?: () => void,
): Promise<StreamObservation> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: TEST_HOST, port, path }, (res) => {
      collect(res, onFirstChunk).then(resolve, reject);
    });
    req.on("error", reject);
  });
}

export function postJson(request: JsonPostRequest): Promise<StreamObservation> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(request.body, "utf8");
    const req = http.request(
      {
        host: TEST_HOST,
        port: request.port,
        path: request.path,
        method: "POST",
        headers: {
          ...request.headers,
          "content-length": String(payload.byteLength),
        },
      },
      (res) => {
        collect(res).then(resolve, reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/**
 * Bounded wait on the observable ready condition: the port answers a request.
 *
 * Only connection failures are retried. A response that arrives with the wrong
 * status or body is a real defect, so it fails immediately instead of being
 * retried until the deadline hides it.
 */
export async function waitForReady(
  launcher: LauncherProcess,
  port: number,
  expectedBody: string,
): Promise<void> {
  const deadline = performance.now() + READY_TIMEOUT_MS;
  for (;;) {
    let response: StreamObservation;
    try {
      response = await get(port, "/");
    } catch (err) {
      if (performance.now() >= deadline) {
        throw new Error(
          `Launcher never became ready on port ${port}: ${String(err)}\nstderr:\n${launcher.stderr()}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      continue;
    }

    if (response.status !== 200 || response.body !== expectedBody) {
      throw new Error(
        `Launcher answered readiness probe with status ${response.status} and body ${JSON.stringify(response.body)}; expected 200 and ${JSON.stringify(expectedBody)}.\nstderr:\n${launcher.stderr()}`,
      );
    }
    return;
  }
}

/**
 * Sends a real WebSocket handshake over a raw socket. `http.request` cannot be
 * used: it interprets a 101 itself and emits `upgrade` rather than `response`,
 * which would hide the very outcome under test.
 */
export function rawUpgrade(port: number): Promise<UpgradeObservation> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, TEST_HOST);
    let received = "";

    const finish = () => {
      socket.destroy();
      const statusLine = received.split("\r\n")[0] ?? "";
      resolve({
        statusLine,
        statusCode: Number(statusLine.split(" ")[1]),
        rawHead: received.split("\r\n\r\n")[0] ?? "",
      });
    };

    socket.setTimeout(10_000);
    socket.on("connect", () => {
      socket.write(
        [
          "GET / HTTP/1.1",
          `Host: ${TEST_HOST}:${port}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      );
    });
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf8");
      if (received.includes("\r\n\r\n")) finish();
    });
    socket.on("timeout", () => {
      socket.destroy();
      reject(new Error(`Upgrade attempt produced no response: "${received}"`));
    });
    socket.on("error", reject);
  });
}

/** Parses SSE frames, recording when each one became complete on the wire. */
export function parseSseFrames(chunks: readonly ReceivedChunk[]): SseFrame[] {
  const frames: SseFrame[] = [];
  let pending = "";
  for (const chunk of chunks) {
    pending += chunk.text;
    for (;;) {
      const boundary = pending.indexOf("\n\n");
      if (boundary < 0) break;
      const frame = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);
      const dataLine = frame
        .split("\n")
        .find((line) => line.startsWith("data:"));
      if (dataLine !== undefined) {
        frames.push({
          data: dataLine.slice("data:".length).trim(),
          atMs: chunk.atMs,
        });
      }
    }
  }
  return frames;
}
