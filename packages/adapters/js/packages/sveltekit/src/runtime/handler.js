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
    });

    const response = await server.respond(request, {
      getClientAddress() {
        return req.socket.remoteAddress || "127.0.0.1";
      },
    });

    const headers = Object.fromEntries(response.headers);
    const setCookies = response.headers.getSetCookie();
    if (setCookies.length) {
      headers["set-cookie"] = setCookies;
    }
    res.writeHead(response.status, headers);

    if (response.body) {
      const reader = response.body.getReader();
      try {
        let done = false;
        while (!done) {
          const result = await reader.read();
          done = result.done;
          if (!done) res.write(result.value);
        }
      } finally {
        reader.releaseLock();
      }
    }

    res.end();
  } catch (err) {
    console.error("[sveltekit] Request error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain" });
    }
    res.end("Internal Server Error");
  }
});

httpServer.listen(port, host, () => {
  console.log(`[sveltekit] Server listening on http://${host}:${port}`);
});
