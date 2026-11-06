import * as fs from "fs";
import * as path from "path";
import type * as http from "http";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".cjs": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

export function serveStaticFile(
  staticDir: string,
  urlPath: string,
  cacheControl: string | undefined,
  res: http.ServerResponse,
  /** Runs after the file's own headers are set and before they are sent. */
  layerHeaders?: (res: http.ServerResponse) => void,
): boolean {
  const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
  let filePath = path.join(staticDir, safePath);

  if (filePath !== staticDir && !filePath.startsWith(staticDir + path.sep)) {
    return false;
  }

  // Directory-index resolution: a directory-style request (e.g. `/` or
  // `/about/`) maps to the `index.html` emitted inside that directory, matching
  // how static hosting / CDNs serve prerendered pages. Without this, a static
  // route target for `/` resolves to the static dir itself (a directory) and
  // 404s.
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, "index.html");
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return false;
  }

  res.setHeader("Content-Type", getMimeType(filePath));
  if (cacheControl) {
    res.setHeader("Cache-Control", cacheControl);
  }
  layerHeaders?.(res);

  res.writeHead(200);
  fs.createReadStream(filePath).pipe(res);
  return true;
}
