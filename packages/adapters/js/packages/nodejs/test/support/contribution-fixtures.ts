/**
 * Fixtures for the two contribution entry points.
 *
 * A contributing caller has already produced its own artifact directory before
 * it calls in, so the fixtures build that state explicitly: the caller's
 * manifest, its static output, and an unrelated file all exist beforehand and
 * are what the isolation assertions compare against.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export const CONTRIBUTE_TIMEOUT_MS = 60_000;

export const ESM_SERVER = `import http from "node:http";
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("ok");
});
server.listen(process.env.PORT, process.env.HOST);
`;

export const CALLER_MANIFEST_MARKER = "CALLER_MANIFEST";
export const STATIC_MARKER = "STATIC_MARKER";

export function writeProjectFile(
  projectRoot: string,
  relativePath: string,
  contents: string,
): void {
  const absolute = join(projectRoot, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents, "utf8");
}

/** A plain Node server project with a conventional, inferable entrypoint. */
export function writeStandaloneProject(projectRoot: string): void {
  writeProjectFile(
    projectRoot,
    "package.json",
    JSON.stringify({ name: "qa", main: "server.js" }),
  );
  writeProjectFile(projectRoot, "server.js", ESM_SERVER);
}

/** A project whose server is declared rather than inferred, under a prefix. */
export function writeDeclaredServerProject(projectRoot: string): void {
  writeProjectFile(
    projectRoot,
    "package.json",
    JSON.stringify({ name: "qa", type: "module" }),
  );
  writeProjectFile(projectRoot, "api/server.js", ESM_SERVER);
}

/**
 * Reproduces what a framework or static adapter leaves behind before calling
 * in: a validated manifest it authored, its static output, and a file this
 * package has no knowledge of.
 */
export function seedCallerOutput(outputDir: string): void {
  mkdirSync(join(outputDir, "static"), { recursive: true });
  writeFileSync(
    join(outputDir, "deployment-manifest.json"),
    `${JSON.stringify(
      {
        version: 1,
        routes: [
          {
            source: "^/.*$",
            target: { kind: "static" },
            fallback: { kind: "static" },
          },
        ],
        compute: {},
        staticAssets: "static",
        note: CALLER_MANIFEST_MARKER,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(
    join(outputDir, "static", "index.html"),
    `<html>${STATIC_MARKER}</html>`,
    "utf8",
  );
  writeFileSync(join(outputDir, "caller-notes.txt"), "caller owned", "utf8");
}

function walkFiles(root: string, current: string, into: string[]): void {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const absolute = join(current, entry.name);
    if (entry.isDirectory()) {
      walkFiles(root, absolute, into);
    } else {
      into.push(relative(root, absolute).split(sep).join("/"));
    }
  }
}

/**
 * Content digest of every file under `root`, keyed by POSIX-relative path, with
 * paths under `compute/` excluded. Byte identity of the remainder is the
 * isolation claim; a digest map makes an unexpected write visible as a changed
 * value rather than only as a changed file count.
 */
export function digestOutsideCompute(root: string): Record<string, string> {
  const files: string[] = [];
  walkFiles(root, root, files);

  const digests: Record<string, string> = {};
  for (const file of files.sort()) {
    if (file === "compute" || file.startsWith("compute/")) {
      continue;
    }
    digests[file] = createHash("sha256")
      .update(readFileSync(join(root, file)))
      .digest("hex");
  }
  return digests;
}
