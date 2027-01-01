import * as http from "node:http";

const server = http.createServer((req, res) => {
  if (req.url?.startsWith("/api/")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ api: true, method: req.method }));
    return;
  }
  res.statusCode = 404;
  res.end("not an api route");
});
server.listen(process.env.PORT);
