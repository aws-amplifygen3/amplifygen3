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
  json(res, 200, {
    handledBy: "static-with-api-server",
    method: req.method,
    path: req.url ?? "/",
  });
});

server.listen(process.env.PORT, process.env.HOST);
