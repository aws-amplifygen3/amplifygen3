import http from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  assert,
  assertEqual,
  finish,
  loadManifest,
  resolveAmplifyDir,
  runSharedManifestChecks,
  test,
} from "./lib.mjs";

// The hosting emulator does not forward client disconnects to compute.
// Start the emitted server directly so the test reaches the adapter's runtime.
async function serveCompute(dir, manifest, check) {
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const compute = manifest.compute.default;
  const child = spawn(process.execPath, [compute.entrypoint], {
    cwd: path.join(dir, compute.directory),
    env: {
      ...process.env,
      AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (data) => (log += data));
  child.stderr.on("data", (data) => (log += data));
  const origin = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 150 && child.exitCode === null; attempt++) {
      try {
        const response = await fetch(origin, {
          signal: AbortSignal.timeout(1000),
        });
        await response.arrayBuffer();
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {}
      await delay(50);
    }
    assert(ready, `compute did not start: ${log}`);
    await check(origin);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      await stopped;
      clearTimeout(timer);
    }
    if (log.trim()) console.error(log);
  }
}

async function stats(origin, id) {
  const response = await fetch(`${origin}/stats?id=${id}`, {
    signal: AbortSignal.timeout(3000),
  });
  assertEqual(response.status, 200, "stats status");
  return response.json();
}

export async function observe(origin) {
  const rows = [];
  for (const mode of ["stream", "reject", "pending", "late"]) {
    const id = randomUUID();
    const request = http.get(`${origin}/stream?mode=${mode}&id=${id}`);
    request.on("error", () => {});
    request.setTimeout(5000, () => request.destroy(new Error("timeout")));
    try {
      if (mode === "stream" || mode === "reject") {
        await new Promise((resolve, reject) => {
          request.once("error", reject);
          request.once("response", (response) => {
            response.on("error", () => {});
            response.once("data", () => {
              response.destroy();
              request.destroy();
              resolve();
            });
          });
        });
      } else {
        // Leave while the body is waiting for its first chunk, or while the
        // endpoint is still preparing the Response.
        let started;
        for (let attempt = 0; attempt < 100; attempt++) {
          started = await stats(origin, id);
          if (started) break;
          await delay(10);
        }
        assert(started, `${mode} endpoint started`);
        request.destroy();
      }
      const immediate = await stats(origin, id);
      await delay(mode === "late" ? 500 : 250);
      const after = await stats(origin, id);
      await delay(100);
      const stable = await stats(origin, id);
      rows.push({ mode, immediate, after, stable });
    } finally {
      request.destroy();
    }
  }

  const id = randomUUID();
  const response = await fetch(`${origin}/stream?mode=complete&id=${id}`, {
    signal: AbortSignal.timeout(5000),
  });
  const body = await response.text();
  rows.push({
    mode: "complete",
    status: response.status,
    cookies: response.headers.getSetCookie(),
    body,
    state: await stats(origin, id),
  });
  const head = await fetch(`${origin}/stream`, {
    method: "HEAD",
    signal: AbortSignal.timeout(3000),
  });
  rows.push({ mode: "head", status: head.status, body: await head.text() });
  return rows;
}

export function verify(rows) {
  for (const row of rows) {
    if (row.mode === "complete") {
      test("all events, status and cookies survive normal completion", () => {
        assertEqual(row.status, 202, "response status");
        assertEqual((row.body.match(/data:/g) ?? []).length, 8, "event count");
        assert(row.body.endsWith("data: 8\n\n"), "last event delivered");
        assertEqual(row.cookies.length, 2, "separate Set-Cookie headers");
        assertEqual(row.state.cancelled, 0, "no cancellation on completion");
        assert(row.state.completed, "producer finished");
      });
    } else if (row.mode === "head") {
      test("bodyless HEAD completes", () => {
        assertEqual(row.status, 204, "HEAD status");
        assertEqual(row.body, "", "HEAD body");
      });
    } else {
      test(`${row.mode}: disconnect cancels the producer and stops generation`, () => {
        assertEqual(row.after.cancelled, 1, "cancel called once");
        assertEqual(row.stable.cancelled, 1, "cancel not repeated");
        assertEqual(
          row.after.produced,
          row.stable.produced,
          "generation stopped",
        );
        assert(!row.after.completed, "stopped before diagnostic limit");
      });
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = resolveAmplifyDir();
  const manifest = loadManifest(dir);
  runSharedManifestChecks(manifest, dir);
  await serveCompute(dir, manifest, async (origin) => {
    const rows = await observe(origin);
    console.log(JSON.stringify(rows, null, 2));
    verify(rows);
  });
  finish("Astro stream disconnect");
}
