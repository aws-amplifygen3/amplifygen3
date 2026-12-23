// Test the emitted compute directly: the emulator's proxy does not forward
// client disconnects to its upstream connection.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assert, assertEqual, testAsync } from "./lib.mjs";
import { checkBackpressure } from "./sveltekit-backpressure.mjs";

export async function checkStreams(amplifyDir, manifest) {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const compute = manifest.compute.default;
  const child = spawn(process.execPath, [compute.entrypoint], {
    cwd: path.join(amplifyDir, compute.directory),
    env: { ...process.env, AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });
  child.on("error", (error) => {
    log += error.message;
  });
  const origin = `http://127.0.0.1:${port}`;
  const readState = async (id) => {
    const response = await fetch(`${origin}/api/stream-state?id=${id}`, {
      signal: AbortSignal.timeout(2000),
    });
    assertEqual(response.status, 200, "stream-state status");
    return response.json();
  };
  try {
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        await readState("ready");
        ready = true;
        break;
      } catch {}
      await delay(50);
    }
    assert(ready, `compute did not start: ${log}`);
    await testAsync(
      "cancels streams and aborts requests on client disconnect",
      async () => {
        const id = randomUUID();
        const response = await fetch(`${origin}/api/stream?id=${id}`, {
          signal: AbortSignal.timeout(5000),
        });
        const reader = response.body.getReader();
        assert(!(await reader.read()).done, "stream produced no data");
        await reader.cancel();
        reader.releaseLock();
        const deadline = Date.now() + 2000;
        let state;
        do {
          state = await readState(id);
          if (state?.cancelled && state.aborted) break;
          await delay(20);
        } while (Date.now() < deadline);
        assert(state?.cancelled && state.aborted, JSON.stringify(state));
        await delay(100);
        assertEqual(
          (await readState(id)).produced,
          state.produced,
          "producer stopped",
        );
      },
    );
    await testAsync("does not abort a normally completed stream", async () => {
      const id = randomUUID();
      const response = await fetch(`${origin}/api/stream?id=${id}&complete=1`, {
        signal: AbortSignal.timeout(5000),
      });
      assertEqual(response.status, 200, "stream status");
      assertEqual(
        await response.text(),
        "chunk\nchunk\nchunk\n",
        "complete body",
      );
      await delay(30);
      const state = await readState(id);
      assertEqual(state.produced, 3, "complete count");
      assert(!state.cancelled && !state.aborted, JSON.stringify(state));
    });
    await checkBackpressure(origin, readState);
    assert(child.exitCode === null, `compute exited: ${log}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      child.kill("SIGTERM");
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
