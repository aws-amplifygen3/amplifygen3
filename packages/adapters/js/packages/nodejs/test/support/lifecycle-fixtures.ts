/**
 * Customer server sources and the timing constants their behavior encodes.
 *
 * The constants live beside the fixture text because the assertions' thresholds
 * are derived from them: a threshold copied independently of the fixture that
 * produces it silently stops meaning anything when one of the two changes.
 */

export const CHUNK_GAP_MS = 300;
export const CHUNK_COUNT = 3;

/**
 * Minimum span between the first and last chunk. The fixture produces
 * `(CHUNK_COUNT - 1) * CHUNK_GAP_MS` = 600ms; a buffered response collapses the
 * span to ~0ms. The threshold sits between the two so neither outcome can pass
 * for the other.
 */
export const MIN_PROGRESSIVE_SPAN_MS = 400;

/** Long enough that a drained in-flight stream cannot be mistaken for a timeout exit. */
export const SIGTERM_GRACE_MS = 4_000;

export const LISTEN_DELAY_MS = 700;

/** Well below LISTEN_DELAY_MS, so the floor proves the wait happened without racing it. */
export const MIN_READINESS_WAIT_MS = 250;

export const HEALTH_BODY = "health-ok";
export const LATE_LISTEN_BODY = "late-ok";

export const EXPECTED_STREAM_BODY = Array.from(
  { length: CHUNK_COUNT },
  (_unused, index) => `chunk-${index + 1}\n`,
).join("");

export const EXPECTED_SSE_DATA = Array.from(
  { length: CHUNK_COUNT },
  (_unused, index) => `{"seq":${index + 1}}`,
);

export const LIFECYCLE_SERVER = `import http from "node:http";

const GAP_MS = ${CHUNK_GAP_MS};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeChunks(res, render) {
  for (let index = 1; index <= ${CHUNK_COUNT}; index += 1) {
    if (index > 1) await sleep(GAP_MS);
    if (res.writableEnded) return;
    res.write(render(index));
  }
  res.end();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://placeholder");

  if (url.pathname === "/stream") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.flushHeaders();
    void writeChunks(res, (index) => "chunk-" + index + "\\n");
    return;
  }

  if (url.pathname === "/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    res.flushHeaders();
    void writeChunks(
      res,
      (index) => "event: tick\\ndata: {\\"seq\\":" + index + "}\\n\\n",
    );
    return;
  }

  if (url.pathname === "/echo") {
    const received = [];
    req.on("data", (chunk) => received.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(received);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          query: url.search,
          contentType: req.headers["content-type"] ?? null,
          traceHeader: req.headers["x-amplify-trace"] ?? null,
          bodyUtf8: raw.toString("utf8"),
          bodyByteLength: raw.byteLength,
        }),
      );
    });
    return;
  }

  res.writeHead(200, { "content-type": "text/plain" });
  res.end("${HEALTH_BODY}");
});

server.listen(process.env.PORT, process.env.HOST);
`;

export const LATE_LISTEN_SERVER = `import http from "node:http";

const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("${LATE_LISTEN_BODY}");
});

setTimeout(
  () => server.listen(process.env.PORT, process.env.HOST),
  ${LISTEN_DELAY_MS},
);
`;
