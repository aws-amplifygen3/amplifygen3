import { createHash, randomUUID } from "node:crypto";
import { get } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { assert, assertEqual, testAsync } from "./lib.mjs";

const CHUNKS = 512;
const CHUNK_SIZE = 65536;
const expected = createHash("sha256");
for (let i = 0; i < CHUNKS; i++) {
  expected.update(Buffer.alloc(CHUNK_SIZE, i % 251));
}
const expectedHash = expected.digest("hex");

export async function checkBackpressure(origin, readState) {
  for (const action of ["resume", "cancel", "reject-cancel"]) {
    await testAsync(`backpressures a slow receiver (${action})`, async () => {
      const id = randomUUID();
      let request;
      let response;
      try {
        response = await new Promise((resolve, reject) => {
          request = get(
            `${origin}/api/backpressure?id=${id}${action === "reject-cancel" ? "&reject=1" : ""}`,
            (incoming) => {
              incoming.pause();
              // Cancellation below deliberately destroys this connection.
              incoming.on("error", () => {});
              resolve(incoming);
            },
          );
          request.on("error", reject);
          request.setTimeout(10_000, () =>
            request.destroy(new Error("stream timed out")),
          );
        });
        assertEqual(response.statusCode, 202, "stream status");
        assertEqual(
          response.headers["set-cookie"]?.length,
          2,
          "separate cookies",
        );
        assertEqual(
          response.headers["content-type"],
          "application/octet-stream",
          "stream type",
        );

        // Let the TCP buffers fill, then require the pull count to stop changing.
        const deadline = Date.now() + 5000;
        let state = await readState(id);
        let stable = false;
        while (Date.now() < deadline) {
          await delay(100);
          const next = await readState(id);
          stable = next?.produced > 0 && next.produced === state?.produced;
          state = next;
          if (stable) break;
        }
        assert(
          stable && !state.completed && state.produced < CHUNKS,
          `producer ran ahead: ${JSON.stringify(state)}`,
        );
        assert(!state.cancelled && !state.aborted, JSON.stringify(state));
        if (action === "resume") {
          const hash = createHash("sha256");
          let bytes = 0;
          for await (const chunk of response) {
            hash.update(chunk);
            bytes += chunk.length;
          }
          assertEqual(bytes, CHUNKS * CHUNK_SIZE, "complete byte count");
          assertEqual(
            hash.digest("hex"),
            expectedHash,
            "ordered complete body",
          );
          state = await readState(id);
          assert(
            state.completed && !state.cancelled && !state.aborted,
            JSON.stringify(state),
          );
        } else {
          response.destroy();
          request.destroy();
          const deadline = Date.now() + 2000;
          do {
            state = await readState(id);
            if (state?.cancelled && state.aborted) break;
            await delay(20);
          } while (Date.now() < deadline);
          assert(
            state?.cancelled && state.aborted && !state.completed,
            JSON.stringify(state),
          );
          await delay(100);
          assertEqual(
            (await readState(id)).produced,
            state.produced,
            "cancelled producer stopped",
          );
        }
      } finally {
        response?.destroy();
        request?.destroy();
      }
    });
  }
}
