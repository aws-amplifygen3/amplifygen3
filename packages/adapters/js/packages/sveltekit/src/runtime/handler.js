import { once } from "node:events";
import { createServer } from "node:http";
import { Server } from "./server/index.js";
import { manifest } from "./server/manifest.js";

const server = new Server(manifest);

await server.init({ env: process.env });

const host = process.env.HOST || "0.0.0.0";
const port = parseInt(process.env.PORT || "3000", 10);

function toHeaders(incoming) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) {
        headers.append(key, v);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function collectBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const httpServer = createServer(async (req, res) => {
  const controller = new AbortController();
  let reader;
  const onDisconnect = () => {
    // A normal close follows end(); only a premature close aborts the app.
    if (res.writableEnded) return;
    controller.abort();
    // Application cleanup can reject. It must not become an unhandled rejection.
    void reader?.cancel().catch(() => {});
  };
  res.on("close", onDisconnect);
  res.on("error", onDisconnect);

  try {
    const protocol = req.headers["x-forwarded-proto"] || "http";
    const authority =
      req.headers["x-forwarded-host"] || req.headers.host || `${host}:${port}`;
    const url = `${protocol}://${authority}${req.url}`;
    const body =
      req.method !== "GET" && req.method !== "HEAD"
        ? await collectBody(req)
        : undefined;

    const request = new Request(url, {
      method: req.method,
      headers: toHeaders(req.headers),
      body,
      duplex: "half",
      signal: controller.signal,
    });

    const response = await server.respond(request, {
      getClientAddress() {
        return req.socket.remoteAddress || "127.0.0.1";
      },
    });

    // The client may have left while the app was still preparing its response.
    if (res.destroyed) {
      void response.body?.cancel().catch(() => {});
      return;
    }

    const headers = Object.fromEntries(response.headers);
    const setCookies = response.headers.getSetCookie();
    if (setCookies.length) {
      headers["set-cookie"] = setCookies;
    }
    res.writeHead(response.status, headers);

    if (response.body) {
      reader = response.body.getReader();
      try {
        let done = false;
        while (!done) {
          const result = await reader.read();
          done = result.done;
          if (!done && !res.write(result.value)) {
            await once(res, "drain", { signal: controller.signal });
          }
        }
      } finally {
        reader.releaseLock();
        reader = undefined;
      }
    }

    res.end();
  } catch (err) {
    if (controller.signal.aborted) return;
    console.error("[sveltekit] Request error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain" });
    }
    res.end("Internal Server Error");
  } finally {
    res.off("close", onDisconnect);
    res.off("error", onDisconnect);
  }
});

httpServer.listen(port, host, () => {
  console.log(`[sveltekit] Server listening on http://${host}:${port}`);
});
