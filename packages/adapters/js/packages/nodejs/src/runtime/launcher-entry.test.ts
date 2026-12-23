import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { bundleProxyEntrypoint } from "@aws-amplifygen3/nodejs-server-runtime/builder";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { freePort } from "../../test/support/lifecycle-process.js";

const RUNTIME_SRC_DIR = dirname(fileURLToPath(import.meta.url));
const TEST_HOST = "127.0.0.1";
const LAUNCH_TIMEOUT_MS = 30_000;
const TEST_GRACE_PERIOD_MS = "1500";

const ESM_SERVER = `import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/env") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ host: process.env.HOST, port: process.env.PORT, nodeEnv: process.env.NODE_ENV }));
    return;
  }
  if (req.url === "/slow") {
    setTimeout(() => { res.writeHead(200); res.end("slow-ok"); }, 300);
    return;
  }
  res.writeHead(200);
  res.end("ok");
});
server.listen(process.env.PORT, process.env.HOST);
`;

const HOST_ECHO_SERVER = `import http from "node:http";
http.createServer((req, res) => {
  const raw = req.rawHeaders.filter((_, i) => i % 2 === 1 && req.rawHeaders[i - 1].toLowerCase() === "host");
  res.end(JSON.stringify({ host: req.headers.host, raw }));
}).listen(process.env.PORT, process.env.HOST);
`;

const CJS_SERVER = `const http = require("node:http");
const server = http.createServer((req, res) => {
  if (req.url === "/env") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ host: process.env.HOST, port: process.env.PORT, nodeEnv: process.env.NODE_ENV }));
    return;
  }
  res.writeHead(200);
  res.end("ok");
});
server.listen(process.env.PORT, process.env.HOST);
`;

/**
 * A customer application laid out inside a compute directory.
 *
 * The compute root is always an ESM package scope because the launcher is
 * bundled as ESM by esbuild. A CommonJS customer entry therefore relies on
 * either a `.cjs` extension or its own nested CommonJS package scope.
 */
interface CustomerApp {
  /** Entry path relative to the compute root, e.g. "server.mjs". */
  readonly entry: string;
  readonly source: string;
  /** package.json written alongside a nested entry, when the entry is nested. */
  readonly appPackageJson?: Record<string, unknown>;
}

let computeRoot: string;
let launcher: ChildProcess | undefined;

beforeEach(() => {
  computeRoot = mkdtempSync(join(tmpdir(), "amplify-nodejs-launcher-"));
});

afterEach(() => {
  if (launcher !== undefined && launcher.exitCode === null) {
    launcher.kill("SIGKILL");
  }
  launcher = undefined;
  rmSync(computeRoot, { recursive: true, force: true });
});

function writeCustomerApp(app: CustomerApp): void {
  writeFileSync(
    join(computeRoot, "package.json"),
    JSON.stringify({ name: "compute", type: "module" }),
    "utf8",
  );

  const entryPath = join(computeRoot, app.entry);
  mkdirSync(dirname(entryPath), { recursive: true });
  writeFileSync(entryPath, app.source, "utf8");

  if (app.appPackageJson !== undefined) {
    writeFileSync(
      join(dirname(entryPath), "package.json"),
      JSON.stringify(app.appPackageJson),
      "utf8",
    );
  }
}

/** Bundles launcher-entry.ts exactly as the compute emitter will, returning the artifact path. */
async function bundleLauncher(
  serverEntry: string,
  moduleSystem: "cjs" | "esm",
  appDir = ".",
): Promise<string> {
  const outfile = join(computeRoot, "index.js");
  await bundleProxyEntrypoint({
    callerDir: RUNTIME_SRC_DIR,
    outfile,
    searchPaths: ["."],
    entrypointFilename: "launcher-entry.ts",
    define: {
      __AMPLIFY_SERVER_ENTRY__: JSON.stringify(serverEntry),
      __AMPLIFY_MODULE_SYSTEM__: JSON.stringify(moduleSystem),
      // These apps sit directly in the compute root rather than in the emitter's
      // `app/`; the chdir into the real app directory is covered end to end in
      // compute-emitter.test.ts.
      __AMPLIFY_APP_DIR__: JSON.stringify(appDir),
    },
  });
  return outfile;
}

function startLauncher(port: number, nodeEnv?: string): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_LAMBDA_HTTP_ENDPOINT: `${TEST_HOST}:${port}`,
    SHUTDOWN_GRACE_PERIOD_MS: TEST_GRACE_PERIOD_MS,
  };
  if (nodeEnv === undefined) {
    delete env.NODE_ENV;
  } else {
    env.NODE_ENV = nodeEnv;
  }

  const child = spawn(process.execPath, ["index.js"], {
    cwd: computeRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.resume();
  child.stderr?.resume();
  return child;
}

function request(
  port: number,
  path: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: TEST_HOST, port, path, headers }, (res) => {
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

async function waitForReady(port: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      await request(port, "/");
      return;
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", (code) => resolve(code));
  });
}

async function readObservedEnv(
  port: number,
): Promise<{ host: string; port: string; nodeEnv: string }> {
  const response = await request(port, "/env");
  expect(response.status).toBe(200);
  return JSON.parse(response.body) as {
    host: string;
    port: string;
    nodeEnv: string;
  };
}

describe("launcher-entry", () => {
  it(
    "maps AWS_LAMBDA_HTTP_ENDPOINT to HOST and PORT for an ESM customer entry",
    async () => {
      writeCustomerApp({ entry: "server.mjs", source: ESM_SERVER });
      await bundleLauncher("./server.mjs", "esm");

      const port = await freePort();
      launcher = startLauncher(port);
      await waitForReady(port);

      const root = await request(port, "/");
      expect(root.status).toBe(200);
      expect(root.body).toBe("ok");

      expect(await readObservedEnv(port)).toEqual({
        host: TEST_HOST,
        port: String(port),
        nodeEnv: "production",
      });
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "loads a CJS customer entry identified by a .cjs extension",
    async () => {
      writeCustomerApp({ entry: "server.cjs", source: CJS_SERVER });
      await bundleLauncher("./server.cjs", "cjs");

      const port = await freePort();
      launcher = startLauncher(port);
      await waitForReady(port);

      expect(await readObservedEnv(port)).toEqual({
        host: TEST_HOST,
        port: String(port),
        nodeEnv: "production",
      });
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "loads a CJS customer entry that owns a nested CommonJS package scope",
    async () => {
      writeCustomerApp({
        entry: "app/server.js",
        source: CJS_SERVER,
        appPackageJson: { name: "customer-app", type: "commonjs" },
      });
      await bundleLauncher("./app/server.js", "cjs");

      const port = await freePort();
      launcher = startLauncher(port);
      await waitForReady(port);

      expect(await readObservedEnv(port)).toEqual({
        host: TEST_HOST,
        port: String(port),
        nodeEnv: "production",
      });
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "replaces Host with X-Forwarded-Host before the application sees the request",
    async () => {
      writeCustomerApp({ entry: "server.mjs", source: HOST_ECHO_SERVER });
      await bundleLauncher("./server.mjs", "esm");

      const port = await freePort();
      launcher = startLauncher(port);
      await waitForReady(port);

      const forwarded = await request(port, "/", {
        host: "abc.lambda-web.us-east-2.on.aws",
        "x-forwarded-host": "app.example.com",
      });
      expect(JSON.parse(forwarded.body)).toEqual({
        host: "app.example.com",
        raw: ["app.example.com"],
      });

      const direct = await request(port, "/", { host: "internal.example" });
      expect(JSON.parse(direct.body)).toEqual({
        host: "internal.example",
        raw: ["internal.example"],
      });
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "preserves an existing NODE_ENV instead of forcing production",
    async () => {
      writeCustomerApp({ entry: "server.mjs", source: ESM_SERVER });
      await bundleLauncher("./server.mjs", "esm");

      const port = await freePort();
      launcher = startLauncher(port, "staging");
      await waitForReady(port);

      expect((await readObservedEnv(port)).nodeEnv).toBe("staging");
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "completes an in-flight request and exits 0 on SIGTERM",
    async () => {
      writeCustomerApp({ entry: "server.mjs", source: ESM_SERVER });
      await bundleLauncher("./server.mjs", "esm");

      const port = await freePort();
      launcher = startLauncher(port);
      await waitForReady(port);

      const inFlight = request(port, "/slow");
      await new Promise((resolve) => setTimeout(resolve, 50));
      launcher.kill("SIGTERM");

      const response = await inFlight;
      expect(response.status).toBe(200);
      expect(response.body).toBe("slow-ok");

      expect(await waitForExit(launcher)).toBe(0);
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "emits no Lambda handler export in the bundled artifact",
    async () => {
      writeCustomerApp({ entry: "server.mjs", source: ESM_SERVER });
      const outfile = await bundleLauncher("./server.mjs", "esm");

      const artifact = readFileSync(outfile, "utf8");
      expect(artifact).not.toMatch(/\bhandler\b/);
      expect(artifact).toContain('serverEntry: "./server.mjs"');
      expect(artifact).toContain('moduleSystem: "esm"');
      expect(artifact).not.toContain("__AMPLIFY_SERVER_ENTRY__");
      expect(artifact).not.toContain("__AMPLIFY_APP_DIR__");
    },
    LAUNCH_TIMEOUT_MS,
  );

  it(
    "exits 1 with a Fatal log when the app directory is missing",
    async () => {
      writeCustomerApp({ entry: "server.mjs", source: ESM_SERVER });
      await bundleLauncher("./server.mjs", "esm", "missing-app");
      const port = await freePort();

      launcher = startLauncher(port);
      let stderr = "";
      launcher.stderr?.setEncoding("utf8");
      launcher.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });

      expect(await waitForExit(launcher)).toBe(1);
      expect(stderr).toMatch(/\[nodejs\] Fatal: .*ENOENT.*chdir/);
    },
    LAUNCH_TIMEOUT_MS,
  );
});
