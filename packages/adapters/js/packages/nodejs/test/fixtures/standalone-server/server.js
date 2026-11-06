import http from "node:http";

function json(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const requestPath = req.url ?? "/";

  if (requestPath === "/health") {
    json(res, 200, { status: "ok", handledBy: "standalone-server" });
    return;
  }

  json(res, 200, {
    handledBy: "standalone-server",
    method: req.method,
    path: requestPath,
  });
});

server.listen(process.env.PORT, process.env.HOST);
