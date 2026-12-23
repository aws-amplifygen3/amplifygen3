import fs from "node:fs";
import http from "node:http";
import path from "node:path";

// Each read resolves against process.cwd(), the way express.static("public"),
// Express's default views directory and dotenv do, and uses a form the
// dependency trace can follow so the files ship in the artifact. Running
// `node lib/server.js` from this directory serves all three.
const publicDir = path.resolve("public");
const viewsDir = path.resolve("views");

function send(res, statusCode, body) {
  res.writeHead(statusCode, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  try {
    if (req.url === "/health") return send(res, 200, "ok");
    if (req.url === "/cwd") return send(res, 200, process.cwd());
    if (req.url === "/hello.txt") {
      return send(
        res,
        200,
        fs.readFileSync(path.join(publicDir, "hello.txt"), "utf8"),
      );
    }
    if (req.url === "/view") {
      return send(
        res,
        200,
        fs.readFileSync(path.join(viewsDir, "index.html"), "utf8"),
      );
    }
    if (req.url === "/data") {
      return send(res, 200, fs.readFileSync(path.resolve("data.txt"), "utf8"));
    }
    send(res, 404, "not found");
  } catch (err) {
    send(res, 500, `${err.code ?? "ERROR"} ${err.path ?? ""}`);
  }
});

server.listen(process.env.PORT, process.env.HOST);
