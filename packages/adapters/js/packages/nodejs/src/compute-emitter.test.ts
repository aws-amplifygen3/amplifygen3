import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { freePort } from "../test/support/lifecycle-process.js";

import { assertPackageableSymlinks, emitCompute } from "./compute-emitter.js";
import { selectionFromFiles } from "./dependency-trace.js";

const TEST_HOST = "127.0.0.1";
const EMIT_TIMEOUT_MS = 30_000;
const TEST_GRACE_PERIOD_MS = "1500";
const CUSTOMER_MARKER = "AMPLIFY_MARKER_UNBUNDLED";

const ESM_SERVER = `import http from "node:http";
// ${CUSTOMER_MARKER}
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("esm-ok");
});
server.listen(process.env.PORT, process.env.HOST);
`;

const CJS_SERVER = `const http = require("node:http");
// ${CUSTOMER_MARKER}
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("cjs-ok");
});
server.listen(process.env.PORT, process.env.HOST);
`;

const OUTSIDE_MARKER = "AMPLIFY_OUTSIDE_MARKER_AWS_SECRET=hunter2";

let projectRoot: string;
let outputDir: string;
let outsideDir: string;
let launcher: ChildProcess | undefined;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "amplify-nodejs-emit-"));
  outputDir = join(projectRoot, ".amplify");
  outsideDir = mkdtempSync(join(tmpdir(), "amplify-nodejs-outside-"));
});

afterEach(() => {
  if (launcher !== undefined && launcher.exitCode === null) {
    launcher.kill("SIGKILL");
  }
  launcher = undefined;
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

// Deliberately does not dereference symlinks: an exfiltration assertion built on
// a dereferencing walk would read the outside target and prove nothing.
function readRealFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const contents: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      contents.push(...readRealFiles(full));
    } else if (entry.isFile()) {
      contents.push(readFileSync(full, "utf8"));
    }
  }
  return contents;
}

function writeProjectFile(relativePath: string, contents: string): void {
  const target = join(projectRoot, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
}

function request(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: TEST_HOST, port, path: "/" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
  });
}

async function startAndAwaitReady(
  computeDir: string,
  port: number,
): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["index.js"], {
    cwd: computeDir,
    env: {
      ...process.env,
      AWS_LAMBDA_HTTP_ENDPOINT: `${TEST_HOST}:${port}`,
      SHUTDOWN_GRACE_PERIOD_MS: TEST_GRACE_PERIOD_MS,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.resume();
  child.stderr?.resume();

  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      await request(port);
      return child;
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

describe("emitCompute", () => {
  it(
    "writes the artifact under a directory derived from computeName",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      expect(existsSync(join(outputDir, "compute", "api", "index.js"))).toBe(
        true,
      );
      expect(existsSync(join(outputDir, "compute", "default"))).toBe(false);
      expect(compute).toEqual({
        runtime: "NodeJs-24.x",
        directory: "compute/api",
        entrypoint: "index.js",
      });
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "emits two distinct directories for two compute names",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);

      const first = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });
      const second = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "admin",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      expect(first.directory).toBe("compute/api");
      expect(second.directory).toBe("compute/admin");
      expect(existsSync(join(outputDir, "compute", "api", "index.js"))).toBe(
        true,
      );
      expect(existsSync(join(outputDir, "compute", "admin", "index.js"))).toBe(
        true,
      );
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "keeps customer code out of the launcher bundle while copying it into the artifact",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "default",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const computeDir = join(outputDir, "compute", "default");
      const bundle = readFileSync(join(computeDir, "index.js"), "utf8");
      expect(bundle).not.toContain(CUSTOMER_MARKER);
      expect(bundle).toContain('"./app/server.mjs"');

      const copied = join(computeDir, "app", "server.mjs");
      expect(readFileSync(copied, "utf8")).toBe(ESM_SERVER);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "packages the whole project verbatim when tracing is disabled",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      writeProjectFile("data/fixture.bin", "\u0000\u0001binary-ish\u00ff");
      writeProjectFile(".env.example", "TOKEN=placeholder\n");
      writeProjectFile(
        "node_modules/left-pad/package.json",
        '{"name":"left-pad","main":"index.js"}',
      );
      writeProjectFile("node_modules/left-pad/index.js", "module.exports=1;\n");
      writeProjectFile("node_modules/native-dep/binding.node", "FAKE-NATIVE");
      // An intentionally empty directory the app expects to exist at startup
      // (e.g. an uploads/ or cache/ dir). Verbatim mode must preserve it.
      mkdirSync(join(projectRoot, "uploads"), { recursive: true });

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
        // The escape hatch: package everything, even files the entry never
        // imports, for a project whose real deps a static trace cannot see.
        trace: false,
      });

      const appDir = join(outputDir, "compute", "api", "app");
      expect(readFileSync(join(appDir, "data", "fixture.bin"), "utf8")).toBe(
        "\u0000\u0001binary-ish\u00ff",
      );
      expect(readFileSync(join(appDir, ".env.example"), "utf8")).toBe(
        "TOKEN=placeholder\n",
      );
      expect(
        readFileSync(
          join(appDir, "node_modules", "left-pad", "index.js"),
          "utf8",
        ),
      ).toBe("module.exports=1;\n");
      expect(
        readFileSync(
          join(appDir, "node_modules", "native-dep", "binding.node"),
          "utf8",
        ),
      ).toBe("FAKE-NATIVE");
      // The intentionally empty directory survived the verbatim copy.
      expect(existsSync(join(appDir, "uploads"))).toBe(true);
      expect(lstatSync(join(appDir, "uploads")).isDirectory()).toBe(true);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "packages traced dependencies (including native .node) but not an install's unused files",
    async () => {
      // A server that statically requires one dependency, which in turn loads a
      // native addon. Everything reachable from the entry must be packaged
      // byte-for-byte; an unrelated installed package and stray files must not.
      writeProjectFile(
        "server.mjs",
        `import http from "node:http";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const used = require("used-dep");
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end(String(used));
});
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeProjectFile(
        "node_modules/used-dep/package.json",
        '{"name":"used-dep","version":"1.0.0","main":"index.js"}',
      );
      writeProjectFile(
        "node_modules/used-dep/index.js",
        'module.exports = require("./native/binding.node");\n',
      );
      writeProjectFile(
        "node_modules/used-dep/native/binding.node",
        "FAKE-NATIVE",
      );
      // A doc inside the used package that the entry never loads.
      writeProjectFile("node_modules/used-dep/README.md", "unused doc\n");
      // An entirely unrelated installed package.
      writeProjectFile(
        "node_modules/unused-dep/package.json",
        '{"name":"unused-dep","main":"index.js"}',
      );
      writeProjectFile(
        "node_modules/unused-dep/index.js",
        "module.exports=1;\n",
      );

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const appDir = join(outputDir, "compute", "api", "app");

      // Reachable: the used dependency, including its native binary byte-for-byte.
      expect(
        readFileSync(
          join(appDir, "node_modules", "used-dep", "index.js"),
          "utf8",
        ),
      ).toBe('module.exports = require("./native/binding.node");\n');
      expect(
        readFileSync(
          join(appDir, "node_modules", "used-dep", "native", "binding.node"),
          "utf8",
        ),
      ).toBe("FAKE-NATIVE");

      // Not reachable: pruned from the artifact.
      expect(
        existsSync(join(appDir, "node_modules", "used-dep", "README.md")),
      ).toBe(false);
      expect(existsSync(join(appDir, "node_modules", "unused-dep"))).toBe(
        false,
      );
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "does not copy the artifact directory into itself",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, "stale-artifact.txt"), "stale", "utf8");

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const appDir = join(outputDir, "compute", "api", "app");
      expect(existsSync(join(appDir, ".amplify"))).toBe(false);
      expect(existsSync(join(appDir, "stale-artifact.txt"))).toBe(false);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "preserves an existing customer package.json inside the copied application",
    async () => {
      const customerPackageJson = '{"name":"customer","type":"module"}';
      writeProjectFile("package.json", customerPackageJson);
      writeProjectFile("server.mjs", ESM_SERVER);

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const computeDir = join(outputDir, "compute", "api");
      expect(
        readFileSync(join(computeDir, "app", "package.json"), "utf8"),
      ).toBe(customerPackageJson);
      expect(
        JSON.parse(readFileSync(join(computeDir, "package.json"), "utf8")),
      ).toEqual({ type: "module" });
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "leaves no partial artifact when the server entry does not exist",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);

      await expect(
        emitCompute({
          projectRoot,
          outputDir,
          computeName: "api",
          serverEntry: "missing-server.mjs",
          moduleSystem: "esm",
        }),
      ).rejects.toThrow(/missing-server\.mjs/);

      expect(existsSync(join(outputDir, "compute", "api"))).toBe(false);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "produces a runnable artifact for an ESM customer entry",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "./server.mjs",
        moduleSystem: "esm",
      });

      const port = await freePort();
      launcher = await startAndAwaitReady(
        join(outputDir, compute.directory),
        port,
      );

      const response = await request(port);
      expect(response.status).toBe(200);
      expect(response.body).toBe("esm-ok");
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "starts the application in its packaged project directory",
    async () => {
      // Application code reads project-relative paths as it does from the
      // project directory in dev. The launcher moves the process to the
      // packaged app root before any application code runs.
      writeProjectFile(
        "server.mjs",
        `import http from "node:http";
import { readFileSync } from "node:fs";
const server = http.createServer((req, res) => {
  try {
    res.writeHead(200);
    res.end(readFileSync("content/greeting.txt", "utf8"));
  } catch (err) {
    res.writeHead(500);
    res.end(err.code ?? "ERR");
  }
});
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeProjectFile("content/greeting.txt", "relative read ok");

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
        includePaths: ["content/greeting.txt"],
      });

      const port = await freePort();
      launcher = await startAndAwaitReady(
        join(outputDir, compute.directory),
        port,
      );

      const response = await request(port);
      expect(response.status).toBe(200);
      expect(response.body).toBe("relative read ok");
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "starts the application in a nominated working directory",
    async () => {
      // A monorepo app runs its dev command from its own package directory
      // while the Amplify project root is the repository. The caller
      // nominates the directory the build ran from, so relative reads
      // resolve as in dev.
      writeProjectFile(
        "apps/store/server.mjs",
        `import http from "node:http";
import { readFileSync } from "node:fs";
const server = http.createServer((req, res) => {
  try {
    res.writeHead(200);
    res.end(readFileSync("content/greeting.txt", "utf8"));
  } catch (err) {
    res.writeHead(500);
    res.end(err.code ?? "ERR");
  }
});
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeProjectFile("apps/store/content/greeting.txt", "storefront copy");
      writeProjectFile("content/greeting.txt", "repository copy");

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "apps/store/server.mjs",
        moduleSystem: "esm",
        workingDirectory: "apps/store",
        includePaths: ["apps/store/content/greeting.txt"],
      });

      const port = await freePort();
      launcher = await startAndAwaitReady(
        join(outputDir, compute.directory),
        port,
      );

      const response = await request(port);
      expect(response.status).toBe(200);
      expect(response.body).toBe("storefront copy");

      await expect(
        emitCompute({
          projectRoot,
          outputDir,
          computeName: "bad",
          serverEntry: "apps/store/server.mjs",
          moduleSystem: "esm",
          workingDirectory: "../outside",
        }),
      ).rejects.toThrow(/workingDirectory/);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "serves from directories whose names look percent-encoded or carry a number sign",
    async () => {
      // `store%20north` and `launch#2` are literal directory names. A URL
      // join would decode or truncate them, so the launcher builds its paths
      // with path operations and hands the ESM loader a pathToFileURL
      // conversion of the entry.
      const reader = `import http from "node:http";
import { readFileSync } from "node:fs";
const server = http.createServer((req, res) => {
  try {
    res.writeHead(200);
    res.end(readFileSync("edition.txt", "utf8"));
  } catch (err) {
    res.writeHead(500);
    res.end(err.code ?? "ERR");
  }
});
server.listen(process.env.PORT, process.env.HOST);
`;
      for (const [name, dir] of [
        ["percent", "apps/store%20north"],
        ["hash", "apps/launch#2"],
      ] as const) {
        writeProjectFile(`${dir}/server.mjs`, reader);
        writeProjectFile(`${dir}/edition.txt`, `${name} edition`);
        const compute = await emitCompute({
          projectRoot,
          outputDir,
          computeName: name,
          serverEntry: `${dir}/server.mjs`,
          moduleSystem: "esm",
          workingDirectory: dir,
          includePaths: [`${dir}/edition.txt`],
        });
        const port = await freePort();
        launcher = await startAndAwaitReady(
          join(outputDir, compute.directory),
          port,
        );
        const response = await request(port);
        expect(response.status).toBe(200);
        expect(response.body).toBe(`${name} edition`);
        launcher.kill("SIGTERM");
        launcher = undefined;
      }
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "creates the nominated directory even when nothing packages into it",
    async () => {
      // A build invoked from a tools directory selects no runtime files under
      // it. The directory must still exist in the artifact, or the launcher
      // silently keeps the platform's working directory and relative reads
      // resolve from the wrong place.
      writeProjectFile(
        "apps/store/server.mjs",
        `import http from "node:http";
import { readFileSync } from "node:fs";
const server = http.createServer((req, res) => {
  try {
    res.writeHead(200);
    res.end(readFileSync("../../apps/store/edition.txt", "utf8"));
  } catch (err) {
    res.writeHead(500);
    res.end(err.code ?? "ERR");
  }
});
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeProjectFile("apps/store/edition.txt", "relative edition");
      writeProjectFile("tools/preview/package.json", "{}\n");

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "apps/store/server.mjs",
        moduleSystem: "esm",
        workingDirectory: "tools/preview",
        includePaths: ["apps/store/edition.txt"],
      });

      expect(
        lstatSync(
          join(outputDir, compute.directory, "app", "tools", "preview"),
        ).isDirectory(),
      ).toBe(true);
      const port = await freePort();
      launcher = await startAndAwaitReady(
        join(outputDir, compute.directory),
        port,
      );
      const response = await request(port);
      expect(response.status).toBe(200);
      expect(response.body).toBe("relative edition");
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "carries every nominated application directory, and only valid ones",
    async () => {
      // A child process the server spawns (the Vite adapter's multiplexed
      // API) starts in a directory that may hold no packaged file. A spawn
      // into a missing directory fails at runtime.
      writeProjectFile(
        "apps/store/server.mjs",
        `import http from "node:http";
const server = http.createServer((req, res) => res.end("ok"));
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeProjectFile("tools/release%20kit/notes.txt", "build tools\n");

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "apps/store/server.mjs",
        moduleSystem: "esm",
        applicationDirectories: ["tools/release%20kit", "data/exports"],
      });
      for (const dir of [
        ["tools", "release%20kit"],
        ["data", "exports"],
      ]) {
        expect(
          lstatSync(
            join(outputDir, compute.directory, "app", ...dir),
          ).isDirectory(),
        ).toBe(true);
      }

      await expect(
        emitCompute({
          projectRoot,
          outputDir,
          computeName: "api",
          serverEntry: "apps/store/server.mjs",
          moduleSystem: "esm",
          applicationDirectories: ["../outside"],
        }),
      ).rejects.toThrow(/applicationDirectories entry .* must stay inside/);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "produces a runnable artifact for a CommonJS customer entry",
    async () => {
      writeProjectFile("server.js", CJS_SERVER);

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.js",
        moduleSystem: "cjs",
      });

      const computeDir = join(outputDir, compute.directory);
      expect(
        JSON.parse(
          readFileSync(join(computeDir, "app", "package.json"), "utf8"),
        ),
      ).toEqual({ type: "commonjs" });

      const port = await freePort();
      launcher = await startAndAwaitReady(computeDir, port);

      const response = await request(port);
      expect(response.status).toBe(200);
      expect(response.body).toBe("cjs-ok");
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "keeps sibling .js files CommonJS for a package-less ESM entry",
    async () => {
      writeProjectFile(
        "server.mjs",
        `import http from "node:http";
import helper from "./helper.js";
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end(helper);
});
server.listen(process.env.PORT, process.env.HOST);
`,
      );
      writeProjectFile("helper.js", `module.exports = "sibling-cjs-ok";\n`);

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const computeDir = join(outputDir, compute.directory);
      expect(
        JSON.parse(
          readFileSync(join(computeDir, "app", "package.json"), "utf8"),
        ),
      ).toEqual({ type: "commonjs" });

      const port = await freePort();
      launcher = await startAndAwaitReady(computeDir, port);

      const response = await request(port);
      expect(response.status).toBe(200);
      expect(response.body).toBe("sibling-cjs-ok");
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "produces a runnable artifact for a nested customer entry",
    async () => {
      writeProjectFile("src/app/server.mjs", ESM_SERVER);

      const compute = await emitCompute({
        projectRoot,
        outputDir,
        computeName: "admin",
        serverEntry: "src/app/server.mjs",
        moduleSystem: "esm",
      });

      const computeDir = join(outputDir, compute.directory);
      expect(readFileSync(join(computeDir, "index.js"), "utf8")).toContain(
        '"./app/src/app/server.mjs"',
      );

      const port = await freePort();
      launcher = await startAndAwaitReady(computeDir, port);

      expect((await request(port)).body).toBe("esm-ok");
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "does not recurse through a symlink that points at the artifact directory",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, "stale-artifact.txt"), "stale", "utf8");
      symlinkSync(outputDir, join(projectRoot, "artifact-link"), "dir");

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const appDir = join(outputDir, "compute", "api", "app");
      expect(existsSync(join(appDir, "artifact-link"))).toBe(false);
      expect(readRealFiles(appDir).join("\n")).not.toContain("stale");
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "preserves a workspace self-link as an internal symlink instead of walking it",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      mkdirSync(join(projectRoot, "node_modules"), { recursive: true });
      symlinkSync(projectRoot, join(projectRoot, "node_modules", "my-app"));

      // trace: false so the self-link (which the entry does not import) is still
      // reproduced — this test is about link handling, not trace selection.
      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
        trace: false,
      });

      const appDir = join(outputDir, "compute", "api", "app");
      const selfLink = join(appDir, "node_modules", "my-app");
      expect(lstatSync(selfLink).isSymbolicLink()).toBe(true);
      expect(realpathSync(selfLink)).toBe(realpathSync(appDir));
      expect(existsSync(join(selfLink, "server.mjs"))).toBe(true);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "excludes the artifact directory when the project root is reached through a symlinked prefix",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      const aliasedProjectRoot = join(outsideDir, "alias");
      symlinkSync(projectRoot, aliasedProjectRoot, "dir");
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, "stale-artifact.txt"), "stale", "utf8");

      await emitCompute({
        projectRoot: aliasedProjectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const appDir = join(outputDir, "compute", "api", "app");
      expect(existsSync(join(appDir, "server.mjs"))).toBe(true);
      expect(existsSync(join(appDir, ".amplify"))).toBe(false);
      expect(readRealFiles(appDir).join("\n")).not.toContain("stale");
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "rejects a directory symlink that resolves outside the project root",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      mkdirSync(join(outsideDir, "vendor"), { recursive: true });
      writeFileSync(
        join(outsideDir, "vendor", "secret.txt"),
        OUTSIDE_MARKER,
        "utf8",
      );
      symlinkSync(join(outsideDir, "vendor"), join(projectRoot, "vendor-link"));

      // trace: false checks every link. The traced-and-escaping case (a link the
      // runtime actually imports) is covered separately below.
      await expect(
        emitCompute({
          projectRoot,
          outputDir,
          computeName: "api",
          serverEntry: "server.mjs",
          moduleSystem: "esm",
          trace: false,
        }),
      ).rejects.toThrow(/vendor-link/);

      expect(existsSync(join(outputDir, "compute", "api"))).toBe(false);
      expect(readRealFiles(outputDir).join("\n")).not.toContain(OUTSIDE_MARKER);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "rejects a file symlink that resolves outside the project root",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      writeFileSync(join(outsideDir, "credentials"), OUTSIDE_MARKER, "utf8");
      symlinkSync(join(outsideDir, "credentials"), join(projectRoot, "creds"));

      await expect(
        emitCompute({
          projectRoot,
          outputDir,
          computeName: "api",
          serverEntry: "server.mjs",
          moduleSystem: "esm",
          trace: false,
        }),
      ).rejects.toThrow(/creds/);

      expect(existsSync(join(outputDir, "compute", "api"))).toBe(false);
      expect(readRealFiles(outputDir).join("\n")).not.toContain(OUTSIDE_MARKER);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "rejects a symlink whose target cannot be resolved",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      symlinkSync(join(projectRoot, "gone"), join(projectRoot, "dangling"));

      await expect(
        emitCompute({
          projectRoot,
          outputDir,
          computeName: "api",
          serverEntry: "server.mjs",
          moduleSystem: "esm",
          trace: false,
        }),
      ).rejects.toThrow(/dangling/);

      expect(existsSync(join(outputDir, "compute", "api"))).toBe(false);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "ignores an unrelated broken symlink the trace does not select",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      // A broken link in an unrelated part of the project (docs, tooling, an
      // unused linked package). The default-traced server imports nothing from
      // it, so packaging must succeed rather than fail resolving it.
      mkdirSync(join(projectRoot, "docs"), { recursive: true });
      symlinkSync(
        join(projectRoot, "docs", "gone"),
        join(projectRoot, "docs", "broken-link"),
      );

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const appDir = join(outputDir, "compute", "api", "app");
      expect(existsSync(join(appDir, "server.mjs"))).toBe(true);
      // The unrelated link was skipped, not reproduced.
      expect(existsSync(join(appDir, "docs", "broken-link"))).toBe(false);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "does not read an unrelated unreadable directory the trace ruled out",
    async () => {
      writeProjectFile("server.mjs", ESM_SERVER);
      // A directory the entrypoint never imports from, which cannot be read at
      // all (a secret mount, a root-owned cache). The trace selected nothing
      // inside it, so packaging must not descend into it.
      const secret = join(projectRoot, "private");
      mkdirSync(secret, { recursive: true });
      writeFileSync(join(secret, "credentials"), OUTSIDE_MARKER, "utf8");
      chmodSync(secret, 0o000);

      try {
        // Root-owned mounts are unreadable even for the owner; a test running as
        // root can still read mode-000 directories, so skip rather than assert a
        // condition the environment cannot produce.
        let unreadable = true;
        try {
          readdirSync(secret);
          unreadable = false;
        } catch {
          unreadable = true;
        }
        if (!unreadable) {
          return;
        }

        await emitCompute({
          projectRoot,
          outputDir,
          computeName: "api",
          serverEntry: "server.mjs",
          moduleSystem: "esm",
        });

        const appDir = join(outputDir, "compute", "api", "app");
        expect(existsSync(join(appDir, "server.mjs"))).toBe(true);
        expect(existsSync(join(appDir, "private"))).toBe(false);
        expect(readRealFiles(appDir).join("\n")).not.toContain(OUTSIDE_MARKER);
      } finally {
        chmodSync(secret, 0o700);
      }
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "descends into nested directories that lead to a traced file",
    async () => {
      // Guards against over-pruning: only the leaf is in the traced file set, so
      // every ancestor directory must still be traversed and recreated.
      writeProjectFile(
        "server.mjs",
        `import { deep } from "./a/b/c/deep.js";\nimport http from "node:http";\nhttp.createServer((req, res) => res.end(deep)).listen(process.env.PORT);\n`,
      );
      writeProjectFile("a/b/c/deep.js", `export const deep = "deep-ok";\n`);
      // A sibling subtree at the same depth that nothing imports.
      writeProjectFile("a/b/unused/other.js", `export const other = 1;\n`);

      await emitCompute({
        projectRoot,
        outputDir,
        computeName: "api",
        serverEntry: "server.mjs",
        moduleSystem: "esm",
      });

      const appDir = join(outputDir, "compute", "api", "app");
      expect(readFileSync(join(appDir, "a", "b", "c", "deep.js"), "utf8")).toBe(
        `export const deep = "deep-ok";\n`,
      );
      expect(existsSync(join(appDir, "a", "b", "unused"))).toBe(false);
    },
    EMIT_TIMEOUT_MS,
  );

  it(
    "still rejects an escaping symlink that a traced module imports",
    async () => {
      // The exfiltration guard must hold when tracing is on: a link the runtime
      // actually loads is in the traced set, so it is classified and rejected.
      writeFileSync(join(outsideDir, "secret.js"), OUTSIDE_MARKER, "utf8");
      symlinkSync(join(outsideDir, "secret.js"), join(projectRoot, "ext.js"));
      writeProjectFile(
        "server.mjs",
        `import "./ext.js";\nimport http from "node:http";\nhttp.createServer(() => {}).listen(0);\n`,
      );

      await expect(
        emitCompute({
          projectRoot,
          outputDir,
          computeName: "api",
          serverEntry: "server.mjs",
          moduleSystem: "esm",
        }),
      ).rejects.toThrow(/ext\.js/);

      expect(existsSync(join(outputDir, "compute", "api"))).toBe(false);
      expect(readRealFiles(outputDir).join("\n")).not.toContain(OUTSIDE_MARKER);
    },
    EMIT_TIMEOUT_MS,
  );
});

describe("assertPackageableSymlinks", () => {
  it("skips a stale staging sibling instead of failing on a broken link inside it", async () => {
    writeProjectFile("server.mjs", ESM_SERVER);
    mkdirSync(outputDir, { recursive: true });
    const staging = join(projectRoot, ".amplify.staging-stale");
    mkdirSync(join(staging, "node_modules"), { recursive: true });
    symlinkSync(
      join(staging, "node_modules", "gone"),
      join(staging, "node_modules", "dangling"),
    );

    // include null = tracing disabled: every link is checked, yet the stale
    // staging sibling is still skipped by the staging-prefix rule.
    await expect(
      assertPackageableSymlinks(projectRoot, outputDir, null),
    ).resolves.toBeUndefined();
  });

  it("still rejects a broken symlink that is not inside a staging sibling when tracing is off", async () => {
    writeProjectFile("server.mjs", ESM_SERVER);
    symlinkSync(join(projectRoot, "gone"), join(projectRoot, "dangling"));

    await expect(
      assertPackageableSymlinks(projectRoot, outputDir, null),
    ).rejects.toThrow(/dangling/);
  });

  it("skips an untraced broken symlink when an include set excludes it", async () => {
    writeProjectFile("server.mjs", ESM_SERVER);
    // A broken link the trace never selected — e.g. in docs or unused tooling.
    symlinkSync(join(projectRoot, "gone"), join(projectRoot, "dangling"));

    // The traced set contains only the entrypoint, not "dangling", so the
    // pre-flight must leave the unrelated link alone instead of resolving it.
    await expect(
      assertPackageableSymlinks(
        projectRoot,
        outputDir,
        selectionFromFiles(new Set(["server.mjs"])),
      ),
    ).resolves.toBeUndefined();
  });

  it("does not read an unrelated unreadable directory the include set ruled out", async () => {
    writeProjectFile("server.mjs", ESM_SERVER);
    const secret = join(projectRoot, "private");
    mkdirSync(secret, { recursive: true });
    writeFileSync(join(secret, "credentials"), OUTSIDE_MARKER, "utf8");
    chmodSync(secret, 0o000);

    try {
      let unreadable = true;
      try {
        readdirSync(secret);
        unreadable = false;
      } catch {
        unreadable = true;
      }
      if (!unreadable) {
        return;
      }

      // The pre-flight must prune the subtree exactly as the copy walk does, or
      // it would reject a layout that packaging accepts.
      await expect(
        assertPackageableSymlinks(
          projectRoot,
          outputDir,
          selectionFromFiles(new Set(["server.mjs"])),
        ),
      ).resolves.toBeUndefined();
    } finally {
      chmodSync(secret, 0o700);
    }
  });

  it("still rejects a broken symlink that the include set does select", async () => {
    writeProjectFile("server.mjs", ESM_SERVER);
    symlinkSync(join(projectRoot, "gone"), join(projectRoot, "dangling"));

    // A link the trace DID select must still be classified and rejected.
    await expect(
      assertPackageableSymlinks(
        projectRoot,
        outputDir,
        selectionFromFiles(new Set(["server.mjs", "dangling"])),
      ),
    ).rejects.toThrow(/dangling/);
  });
});
