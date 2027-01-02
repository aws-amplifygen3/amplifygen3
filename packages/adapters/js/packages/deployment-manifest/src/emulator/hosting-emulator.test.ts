import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { HostingManifest } from "../types.js";

const emulatorPath = join(process.cwd(), "src/emulator/hosting-emulator.ts");
const tsxPath = join(process.cwd(), "../../node_modules/tsx/dist/cli.mjs");

let outputDir: string | undefined;
let emulator: ChildProcessWithoutNullStreams | undefined;
let emulatorOutput = "";

async function getAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to allocate an emulator test port"));
        return;
      }

      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve(address.port);
        }
      });
    });
  });
}

async function ensureOutputDir(): Promise<string> {
  outputDir ??= await mkdtemp(join(tmpdir(), "amplify-hosting-emulator-"));
  return outputDir;
}

async function writeOutputFile(
  relativePath: string,
  content: string,
): Promise<void> {
  const filePath = join(await ensureOutputDir(), relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

/**
 * Compute entrypoint that reports its own name and the port it was told to
 * bind. Asserting on that port proves the emulator threaded a per-compute
 * `AWS_LAMBDA_HTTP_ENDPOINT` rather than a shared constant.
 */
function computeEntrypointSource(name: string): string {
  return [
    'const http = require("http");',
    'const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT || "";',
    'const port = Number(endpoint.split(":").pop());',
    "http",
    "  .createServer((req, res) => {",
    '    res.writeHead(200, { "Content-Type": "text/plain" });',
    `    res.end("${name}:" + port);`,
    "  })",
    '  .listen(port, "localhost");',
  ].join("\n");
}

async function spawnEmulator(
  manifest: HostingManifest,
  env: NodeJS.ProcessEnv = {},
): Promise<number> {
  await writeOutputFile(
    "deployment-manifest.json",
    JSON.stringify(manifest, null, 2),
  );

  const port = await getAvailablePort();
  emulatorOutput = "";
  emulator = spawn(
    process.execPath,
    [tsxPath, emulatorPath, "--output-dir", outputDir!, "--port", String(port)],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } },
  );
  emulator.stdout.on("data", (chunk: Buffer) => {
    emulatorOutput += chunk.toString();
  });
  emulator.stderr.on("data", (chunk: Buffer) => {
    emulatorOutput += chunk.toString();
  });

  return port;
}

async function startEmulator(
  manifest: HostingManifest,
  env: NodeJS.ProcessEnv = {},
): Promise<string> {
  const port = await spawnEmulator(manifest, env);

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for hosting emulator startup: ${emulatorOutput}`,
        ),
      );
    }, 10_000);

    const onData = () => {
      if (emulatorOutput.includes("Hosting emulator listening")) {
        clearTimeout(timeout);
        resolve();
      }
    };
    emulator!.stdout.on("data", onData);
    onData();
    emulator!.once("exit", (code) => {
      clearTimeout(timeout);
      reject(
        new Error(
          `hosting emulator exited before startup with code ${code}: ${emulatorOutput}`,
        ),
      );
    });
  });

  return `http://127.0.0.1:${port}`;
}

async function startEmulatorExpectingExit(
  manifest: HostingManifest,
): Promise<number | null> {
  await spawnEmulator(manifest);

  return new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`hosting emulator did not exit: ${emulatorOutput}`));
    }, 10_000);
    emulator!.once("exit", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });
}

async function fetchWhenComputeReady(url: string): Promise<Response> {
  const deadline = Date.now() + 15_000;
  let last: Response | undefined;

  while (Date.now() < deadline) {
    last = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (last.status !== 502) {
      return last;
    }
    await last.text();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`Compute never became reachable for ${url}`);
}

function loggedComputePorts(): Map<string, number> {
  const ports = new Map<string, number>();
  const pattern = /Starting compute server "([^"]+)" from .+ on port (\d+)/g;
  for (const match of emulatorOutput.matchAll(pattern)) {
    ports.set(match[1], Number(match[2]));
  }
  return ports;
}

function computeManifest(
  computeNames: string[],
  extraCompute: Record<string, HostingManifest["compute"][string]> = {},
): HostingManifest {
  const compute: HostingManifest["compute"] = { ...extraCompute };
  for (const name of computeNames) {
    compute[name] = {
      runtime: "NodeJs-24.x",
      directory: `compute/${name}`,
      entrypoint: "index.js",
    };
  }

  return {
    version: 1,
    routes: Object.keys(compute).map((name) => ({
      source: `^/${name}`,
      target: { kind: "compute", computeName: name },
      fallback: { kind: "compute", computeName: name },
    })),
    compute,
    staticAssets: "",
  };
}

afterEach(async () => {
  if (emulator && emulator.exitCode === null) {
    emulator.kill("SIGTERM");
    await new Promise<void>((resolve) =>
      emulator!.once("exit", () => resolve()),
    );
  }
  emulator = undefined;
  emulatorOutput = "";

  if (outputDir) {
    await rm(outputDir, { recursive: true, force: true });
  }
  outputDir = undefined;
});

describe("hosting emulator static origin", () => {
  it("does not expose deployment output when staticAssets is empty", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "static" },
          fallback: { kind: "static" },
        },
      ],
      compute: {
        default: {
          runtime: "NodeJs-24.x",
          directory: "compute/default",
          entrypoint: "missing-entrypoint.js",
        },
      },
      staticAssets: "",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("compute/default/private-artifact.txt", "private");

    const requestPaths = [
      "/deployment-manifest.json",
      "/compute/default/private-artifact.txt",
    ];
    const responses = await Promise.all(
      requestPaths.map((requestPath) => fetch(`${baseUrl}${requestPath}`)),
    );

    for (const [index, response] of responses.entries()) {
      const requestPath = requestPaths[index];
      expect(response.status, requestPath).toBe(404);
      expect(await response.text(), requestPath).toBe("Not Found");
    }
  });

  it("preserves static index serving and response headers", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: {
            kind: "static",
            cacheControl: "public, max-age=3600",
          },
          headers: { "X-Route-Header": "preserved" },
          fallback: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/index.html", "<h1>static home</h1>");

    const response = await fetch(`${baseUrl}/`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("x-route-header")).toBe("preserved");
    expect(await response.text()).toBe("<h1>static home</h1>");
  });
});

describe("hosting emulator headers target", () => {
  it("applies a fallback-less headers route and continues to a later serving route", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: { "X-Route-Header": "applied" },
        },
        {
          source: "^/.*$",
          target: { kind: "static", cacheControl: "public, max-age=3600" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/index.html", "<h1>static home</h1>");

    const response = await fetch(`${baseUrl}/`);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-route-header")).toBe("applied");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await response.text()).toBe("<h1>static home</h1>");
  });

  it("accumulates headers from multiple headers routes before the serving route", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: { "X-First": "1" },
        },
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: { "X-Second": "2" },
        },
        {
          source: "^/.*$",
          target: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/index.html", "<h1>static home</h1>");

    const response = await fetch(`${baseUrl}/`);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-first")).toBe("1");
    expect(response.headers.get("x-second")).toBe("2");
    expect(await response.text()).toBe("<h1>static home</h1>");
  });

  it("applies the last matching route's value for a duplicate header key", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: { "X-Dup": "first" },
        },
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: { "X-Dup": "second" },
        },
        {
          source: "^/.*$",
          target: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/index.html", "<h1>static home</h1>");

    const response = await fetch(`${baseUrl}/`);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-dup")).toBe("second");
    expect(await response.text()).toBe("<h1>static home</h1>");
  });

  it("returns 404 for a fallback-less headers route with no later serving route", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/only-headers$",
          target: { kind: "headers" },
          headers: { "X-Route-Header": "applied" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);

    const response = await fetch(`${baseUrl}/only-headers`);

    expect(response.status).toBe(404);
  });

  it("skips a conditional headers route when its condition is not met", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: { "X-Conditional": "applied" },
          condition: {
            operationType: "Header",
            key: "x-trigger",
            value: "yes",
            operation: "Eq",
          },
        },
        {
          source: "^/.*$",
          target: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/index.html", "<h1>static home</h1>");

    const response = await fetch(`${baseUrl}/`);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-conditional")).toBeNull();
    expect(await response.text()).toBe("<h1>static home</h1>");
  });

  it("applies a conditional headers route when its condition is met", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: { "X-Conditional": "applied" },
          condition: {
            operationType: "Header",
            key: "x-trigger",
            value: "yes",
            operation: "Eq",
          },
        },
        {
          source: "^/.*$",
          target: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/index.html", "<h1>static home</h1>");

    const response = await fetch(`${baseUrl}/`, {
      headers: { "x-trigger": "yes" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-conditional")).toBe("applied");
    expect(await response.text()).toBe("<h1>static home</h1>");
  });

  it("skips a conditioned route with a fallback when its condition is not met", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/page$",
          target: { kind: "rewrite", targetUri: "/page.rsc.html" },
          headers: { "content-type": "text/x-component" },
          condition: {
            operationType: "Header",
            key: "rsc",
            value: "1",
            operation: "Eq",
          },
          fallback: { kind: "static" },
        },
        {
          source: "^/page$",
          target: { kind: "rewrite", targetUri: "/page.html" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/page.html", "<h1>page</h1>");
    await writeOutputFile("static/page.rsc.html", "0:flight");

    const document = await fetch(`${baseUrl}/page`);
    expect(document.status).toBe(200);
    expect(document.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await document.text()).toBe("<h1>page</h1>");

    const flight = await fetch(`${baseUrl}/page`, { headers: { rsc: "1" } });
    expect(flight.status).toBe(200);
    expect(flight.headers.get("content-type")).toBe("text/x-component");
    expect(await flight.text()).toBe("0:flight");
  });

  it("uses target.cacheControl when no route header sets Cache-Control", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: {
            "X-Frame-Options": "DENY",
          },
        },
        {
          source: "^/_next/static/.*$",
          target: {
            kind: "static",
            cacheControl: "public, max-age=31536000, immutable",
          },
          fallback: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile(
      "static/_next/static/chunks/app.js",
      "console.log(1);",
    );

    const response = await fetch(`${baseUrl}/_next/static/chunks/app.js`);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await response.text()).toBe("console.log(1);");
  });

  it("a headers route's Cache-Control overrides the serving route's target.cacheControl", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: { "Cache-Control": "public, max-age=60" },
        },
        {
          source: "^/.*$",
          target: {
            kind: "static",
            cacheControl: "public, max-age=0, s-maxage=3600",
          },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/probe.txt", "probe");

    const response = await fetch(`${baseUrl}/probe.txt`);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(await response.text()).toBe("probe");
  });

  it("the serving route's own headers override a headers route's Cache-Control", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "headers" },
          headers: {
            "X-Frame-Options": "DENY",
            "Cache-Control": "public, max-age=60",
          },
        },
        {
          source: "^/_next/static/.*$",
          target: {
            kind: "static",
            cacheControl: "public, max-age=31536000, immutable",
          },
          headers: { "cache-control": "public, max-age=31536000, immutable" },
          fallback: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile(
      "static/_next/static/chunks/app.js",
      "console.log(1);",
    );

    const response = await fetch(`${baseUrl}/_next/static/chunks/app.js`);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await response.text()).toBe("console.log(1);");
  });
});

describe("hosting emulator compute route headers", () => {
  it("lets route headers replace the compute origin's and appends route Set-Cookie", async () => {
    await writeOutputFile(
      "compute/alpha/index.js",
      [
        'const http = require("http");',
        'const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT || "";',
        'const port = Number(endpoint.split(":").pop());',
        "http",
        "  .createServer((req, res) => {",
        "    res.writeHead(200, {",
        '      "Content-Type": "text/plain",',
        '      "Cache-Control": "no-store",',
        '      "X-Origin-Only": "origin",',
        '      "Set-Cookie": "origin=1",',
        "    });",
        '    res.end("alpha");',
        "  })",
        '  .listen(port, "localhost");',
      ].join("\n"),
    );
    const manifest = computeManifest(["alpha"]);
    manifest.routes.unshift({
      source: "^/.*$",
      target: { kind: "headers" },
      headers: {
        "Cache-Control": "public, max-age=60",
        "Set-Cookie": "route=1",
      },
    });
    const baseUrl = await startEmulator(manifest);

    const response = await fetchWhenComputeReady(`${baseUrl}/alpha`);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(response.headers.get("x-origin-only")).toBe("origin");
    expect(response.headers.getSetCookie()).toEqual(["origin=1", "route=1"]);
    expect(await response.text()).toBe("alpha");
  });
});

describe("hosting emulator static fallback", () => {
  it("runs a compute fallback when no static root exists", async () => {
    await writeOutputFile(
      "compute/alpha/index.js",
      computeEntrypointSource("alpha"),
    );
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/.*$",
          target: { kind: "static" },
          fallback: { kind: "compute", computeName: "alpha" },
        },
      ],
      compute: {
        alpha: {
          runtime: "NodeJs-24.x",
          directory: "compute/alpha",
          entrypoint: "index.js",
        },
      },
      staticAssets: "",
    };
    const baseUrl = await startEmulator(manifest);

    const response = await fetchWhenComputeReady(`${baseUrl}/anything`);
    const ports = loggedComputePorts();

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`alpha:${ports.get("alpha")}`);
  });
});

describe("hosting emulator compute dispatch", () => {
  it("routes a single compute to its allocated port", async () => {
    await writeOutputFile(
      "compute/alpha/index.js",
      computeEntrypointSource("alpha"),
    );
    const baseUrl = await startEmulator(computeManifest(["alpha"]));

    const response = await fetchWhenComputeReady(`${baseUrl}/alpha`);
    const ports = loggedComputePorts();

    expect(response.status).toBe(200);
    expect(ports.size).toBe(1);
    expect(await response.text()).toBe(`alpha:${ports.get("alpha")}`);
  });

  it("gives each compute a distinct port and dispatches by computeName", async () => {
    await writeOutputFile(
      "compute/alpha/index.js",
      computeEntrypointSource("alpha"),
    );
    await writeOutputFile(
      "compute/beta/index.js",
      computeEntrypointSource("beta"),
    );
    const baseUrl = await startEmulator(computeManifest(["alpha", "beta"]));

    const alpha = await fetchWhenComputeReady(`${baseUrl}/alpha`);
    const beta = await fetchWhenComputeReady(`${baseUrl}/beta`);
    const ports = loggedComputePorts();

    expect(ports.size).toBe(2);
    expect(ports.get("alpha")).not.toBe(ports.get("beta"));
    expect(await alpha.text()).toBe(`alpha:${ports.get("alpha")}`);
    expect(await beta.text()).toBe(`beta:${ports.get("beta")}`);
  });

  it("keeps concurrent requests to different computes separate", async () => {
    await writeOutputFile(
      "compute/alpha/index.js",
      computeEntrypointSource("alpha"),
    );
    await writeOutputFile(
      "compute/beta/index.js",
      computeEntrypointSource("beta"),
    );
    const baseUrl = await startEmulator(computeManifest(["alpha", "beta"]));
    await fetchWhenComputeReady(`${baseUrl}/alpha`);
    await fetchWhenComputeReady(`${baseUrl}/beta`);

    const requested = ["alpha", "beta", "beta", "alpha", "alpha", "beta"];
    const bodies = await Promise.all(
      requested.map(async (name) => {
        const response = await fetch(`${baseUrl}/${name}`);
        return response.text();
      }),
    );
    const ports = loggedComputePorts();

    expect(bodies).toEqual(
      requested.map((name) => `${name}:${ports.get(name)}`),
    );
  });

  it("fails fast when a route names a declared compute that never started", async () => {
    await writeOutputFile(
      "compute/alpha/index.js",
      computeEntrypointSource("alpha"),
    );
    const manifest = computeManifest(["alpha"], {
      ghost: {
        runtime: "NodeJs-24.x",
        directory: "compute/ghost",
        entrypoint: "index.js",
      },
    });
    const baseUrl = await startEmulator(manifest);

    const response = await fetch(`${baseUrl}/ghost`, {
      signal: AbortSignal.timeout(5_000),
    });
    const body = await response.text();

    expect(response.status).toBe(502);
    expect(body).toContain('compute server "ghost"');
    expect(body).toContain("was not started");
    expect(emulatorOutput).toContain('compute server "ghost"');
    expect((await fetchWhenComputeReady(`${baseUrl}/alpha`)).status).toBe(200);
  });

  it("rejects a manifest whose route names an undeclared compute at startup", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/ghost",
          target: { kind: "compute", computeName: "ghost" },
          fallback: { kind: "compute", computeName: "ghost" },
        },
      ],
      compute: {},
      staticAssets: "",
    };

    const exitCode = await startEmulatorExpectingExit(manifest);

    expect(exitCode).toBe(1);
    expect(emulatorOutput).toContain('computeName "ghost" does not exist');
  });
});

/**
 * A middleware compute speaking the Amplify middleware protocol:
 *   /mw-redirect  -> earlyResponse 307 Location: /weather/cairo
 *   /mw-block     -> earlyResponse 403 with a body
 *   /mw-rewrite   -> modifiedRequest req-uri /rewritten + response header op
 *   /mw-override  -> modifiedRequest removing x-powered-by, overriding cache-control, appending a cookie
 *   anything else -> modifiedRequest adding `x-mw: hit` to the response
 *   /mw-body      -> earlyResponse echoing the request body it received
 */
function middlewareEntrypointSource(): string {
  return [
    'const http = require("http");',
    'const port = Number((process.env.AWS_LAMBDA_HTTP_ENDPOINT || "").split(":").pop());',
    "http.createServer((req, res) => {",
    '  const path = (req.url || "/").split("?")[0];',
    "  let body = [];",
    '  req.on("data", (c) => body.push(c));',
    '  req.on("end", () => {',
    '    if (path === "/mw-redirect") {',
    '      res.writeHead(307, { "x-amplify-middleware-result": "earlyResponse", location: "/weather/cairo" });',
    "      return res.end();",
    "    }",
    '    if (path === "/mw-block") {',
    '      res.writeHead(403, { "x-amplify-middleware-result": "earlyResponse", "content-type": "text/plain" });',
    '      return res.end("blocked");',
    "    }",
    '    if (path === "/mw-body") {',
    '      res.writeHead(200, { "x-amplify-middleware-result": "earlyResponse", "content-type": "text/plain" });',
    '      return res.end("body=" + Buffer.concat(body).toString());',
    "    }",
    '    if (path === "/mw-rewrite") {',
    "      res.writeHead(200, {",
    '        "x-amplify-middleware-result": "modifiedRequest",',
    '        "x-amplify-middleware-req-uri": "/rewritten",',
    '        "x-amplify-middleware-req-0-header-append-x-injected": "yes",',
    '        "x-amplify-middleware-res-1-header-append-x-mw": "rewrote",',
    "      });",
    "      return res.end();",
    "    }",
    '    if (path === "/mw-override") {',
    "      res.writeHead(200, {",
    '        "x-amplify-middleware-result": "modifiedRequest",',
    '        "x-amplify-middleware-res-0-header-remove-x-powered-by": "",',
    '        "x-amplify-middleware-res-1-header-append-cache-control": "no-store",',
    '        "x-amplify-middleware-res-2-header-append-set-cookie": "mw=1",',
    "      });",
    "      return res.end();",
    "    }",
    '    res.writeHead(200, { "x-amplify-middleware-result": "modifiedRequest", "x-amplify-middleware-res-0-header-append-x-mw": "hit" });',
    "    res.end();",
    "  });",
    '}).listen(port, "localhost");',
  ].join("\n");
}

/** An origin compute that echoes the path, method and one request header. */
function echoEntrypointSource(): string {
  return [
    'const http = require("http");',
    'const port = Number((process.env.AWS_LAMBDA_HTTP_ENDPOINT || "").split(":").pop());',
    "http.createServer((req, res) => {",
    "  let body = [];",
    '  req.on("data", (c) => body.push(c));',
    '  req.on("end", () => {',
    '    res.writeHead(200, { "content-type": "text/plain", "x-origin": "echo", "x-powered-by": "origin", "cache-control": "public, max-age=60", "set-cookie": "origin=1" });',
    '    res.end(`${req.method} ${req.url} injected=${req.headers["x-injected"] || "-"} body=${Buffer.concat(body).toString()}`);',
    "  });",
    '}).listen(port, "localhost");',
  ].join("\n");
}

describe("hosting emulator rewrite target", () => {
  it("serves the rewritten static file while the URL stays unchanged", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/$",
          target: {
            kind: "rewrite",
            targetUri: "/index.html",
            cacheControl: "public, max-age=3600",
          },
          fallback: { kind: "static" },
        },
        {
          source: "^/.*$",
          target: { kind: "static" },
          fallback: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/index.html", "<h1>rewritten home</h1>");

    const response = await fetch(`${baseUrl}/`, { redirect: "manual" });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await response.text()).toBe("<h1>rewritten home</h1>");
  });

  it("runs the fallback with the original URL when the rewrite target is missing", async () => {
    await writeOutputFile("compute/origin/index.js", echoEntrypointSource());
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/gallery$",
          target: { kind: "rewrite", targetUri: "/gallery.html" },
          fallback: { kind: "compute", computeName: "origin" },
        },
      ],
      compute: {
        origin: {
          runtime: "NodeJs-24.x",
          directory: "compute/origin",
          entrypoint: "index.js",
        },
      },
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/.keep", "");

    const response = await fetchWhenComputeReady(`${baseUrl}/gallery`);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("GET /gallery ");
  });

  it("expands $N capture references in redirect and rewrite targetUri", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/legacy(?:/(.*?))?/?$",
          target: {
            kind: "redirect",
            statusCode: 301,
            targetUri: "/archive/$1",
          },
          fallback: { kind: "static" },
        },
        {
          source: "^/pages/([^/]+)$",
          target: { kind: "rewrite", targetUri: "/$1.html" },
          fallback: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/about.html", "about page");

    const redirect = await fetch(`${baseUrl}/legacy/2024/post`, {
      redirect: "manual",
    });
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get("location")).toBe("/archive/2024/post");

    const rewrite = await fetch(`${baseUrl}/pages/about`);
    expect(rewrite.status).toBe(200);
    expect(await rewrite.text()).toBe("about page");
  });
});

describe("hosting emulator image optimization passthrough", () => {
  it("serves the unoptimized source image for a local url= request", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/_next/image$",
          target: { kind: "imageOptimization" },
          fallback: { kind: "static" },
        },
        {
          source: "^/_ipx(/.*)?$",
          target: { kind: "imageOptimization" },
          fallback: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/sky.png", "PNGBYTES");

    const next = await fetch(
      `${baseUrl}/_next/image?url=%2Fsky.png&w=128&q=75`,
    );
    expect(next.status).toBe(200);
    expect(next.headers.get("content-type")).toBe("image/png");
    expect(next.headers.get("x-amplify-emulator-image")).toBe(
      "passthrough-unoptimized",
    );
    expect(await next.text()).toBe("PNGBYTES");

    const ipxQuery = await fetch(`${baseUrl}/_ipx?url=%2Fsky.png&w=640`);
    expect(ipxQuery.status).toBe(200);
    expect(await ipxQuery.text()).toBe("PNGBYTES");

    const ipxPath = await fetch(`${baseUrl}/_ipx/w_128/sky.png`);
    expect(ipxPath.status).toBe(200);
    expect(await ipxPath.text()).toBe("PNGBYTES");
  });

  it("falls through to the fallback when the image cannot be resolved", async () => {
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/_next/image$",
          target: { kind: "imageOptimization" },
          fallback: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/.keep", "");

    const response = await fetch(`${baseUrl}/_next/image?url=%2Fmissing.png`);
    expect(response.status).toBe(404);
  });

  it("fetches a remote image only when imageSettings allow its host", async () => {
    // A local HTTP server stands in for the remote image host.
    const remote = createHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "image/png" });
      res.end("REMOTEPNG");
    });
    await new Promise<void>((resolve) =>
      remote.listen(0, "127.0.0.1", () => resolve()),
    );
    const remotePort = (remote.address() as { port: number }).port;

    try {
      const manifest: HostingManifest = {
        version: 1,
        routes: [
          {
            source: "^/_next/image$",
            target: { kind: "imageOptimization" },
            fallback: { kind: "static" },
          },
        ],
        compute: {},
        staticAssets: "static",
        imageSettings: {
          sizes: [640],
          domains: ["127.0.0.1"],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      };
      // The stand-in remote host is loopback, which the emulator refuses by
      // default (see the test below); lift that for this test only.
      const baseUrl = await startEmulator(manifest, {
        AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS: "1",
      });
      await writeOutputFile("static/.keep", "");

      const allowed = await fetch(
        `${baseUrl}/_next/image?url=${encodeURIComponent(`http://127.0.0.1:${remotePort}/a.png`)}`,
      );
      expect(allowed.status).toBe(200);
      expect(await allowed.text()).toBe("REMOTEPNG");

      // Same server, reached by a hostname that is not allow-listed.
      const denied = await fetch(
        `${baseUrl}/_next/image?url=${encodeURIComponent(`http://localhost:${remotePort}/a.png`)}`,
      );
      expect(denied.status).toBe(404);
      expect(emulatorOutput).toContain("refusing remote image localhost");
    } finally {
      await new Promise<void>((resolve) => remote.close(() => resolve()));
    }
  });
});

it("refuses a remote image host that resolves to a private address, even when imageSettings allow it", async () => {
  const remote = createHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "image/png" });
    res.end("never served");
  });
  await new Promise<void>((resolve) =>
    remote.listen(0, "127.0.0.1", () => resolve()),
  );
  const remotePort = (remote.address() as { port: number }).port;
  try {
    await writeOutputFile("static/.keep", "");
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/_next/image$",
          target: { kind: "imageOptimization" },
          fallback: { kind: "static" },
        },
      ],
      compute: {},
      staticAssets: "static",
      imageSettings: {
        sizes: [128],
        domains: ["127.0.0.1"],
        remotePatterns: [],
        formats: ["image/webp"],
        minimumCacheTTL: 60,
        dangerouslyAllowSVG: false,
      },
    };
    const baseUrl = await startEmulator(manifest);
    const response = await fetch(
      `${baseUrl}/_next/image?url=${encodeURIComponent(`http://127.0.0.1:${remotePort}/a.png`)}`,
    );
    expect(response.status).not.toBe(200);
    expect(emulatorOutput).toContain(
      "resolves to a private, loopback or link-local address",
    );
  } finally {
    await new Promise<void>((resolve) => remote.close(() => resolve()));
  }
});

describe("hosting emulator middleware.preCache", () => {
  async function startWithMiddleware(includeBody: boolean): Promise<string> {
    await writeOutputFile("compute/origin/index.js", echoEntrypointSource());
    await writeOutputFile(
      "compute/middleware/index.js",
      middlewareEntrypointSource(),
    );
    const manifest: HostingManifest = {
      version: 1,
      routes: [
        {
          source: "^/static-page$",
          target: { kind: "static" },
          fallback: { kind: "compute", computeName: "origin" },
        },
        {
          source: "^/.*$",
          target: { kind: "compute", computeName: "origin" },
          fallback: { kind: "static" },
        },
      ],
      compute: {
        origin: {
          runtime: "NodeJs-24.x",
          directory: "compute/origin",
          entrypoint: "index.js",
        },
        middleware: {
          runtime: "NodeJs-24.x",
          directory: "compute/middleware",
          entrypoint: "index.js",
        },
      },
      staticAssets: "static",
      middleware: {
        preCache: {
          computeName: "middleware",
          includeBody,
          matcher: [{ source: "^/(?!skip-mw).*$" }],
        },
      },
    };
    const baseUrl = await startEmulator(manifest);
    await writeOutputFile("static/static-page", "static content");
    return baseUrl;
  }

  it("relays an earlyResponse redirect from middleware", async () => {
    const baseUrl = await startWithMiddleware(false);
    const response = await fetchWhenComputeReady(`${baseUrl}/mw-redirect`);
    // fetchWhenComputeReady follows redirects by default; check manually.
    expect(response.status).not.toBe(502);
    const manual = await fetch(`${baseUrl}/mw-redirect`, {
      redirect: "manual",
    });
    expect(manual.status).toBe(307);
    expect(manual.headers.get("location")).toBe("/weather/cairo");
    expect(manual.headers.get("x-amplify-middleware-result")).toBeNull();
  });

  it("relays an earlyResponse body and status", async () => {
    const baseUrl = await startWithMiddleware(false);
    const response = await fetchWhenComputeReady(`${baseUrl}/mw-block`);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("blocked");
  });

  it("applies a modifiedRequest rewrite plus request/response header ops before routing", async () => {
    const baseUrl = await startWithMiddleware(false);
    const response = await fetchWhenComputeReady(`${baseUrl}/mw-rewrite`);
    expect(response.status).toBe(200);
    // The origin received the rewritten URL and the injected request header...
    expect(await response.text()).toContain("GET /rewritten injected=yes");
    // ...and the response carries the middleware's response header op plus the origin's own.
    expect(response.headers.get("x-mw")).toBe("rewrote");
    expect(response.headers.get("x-origin")).toBe("echo");
  });

  it("layers middleware response ops over origin headers (remove and override win)", async () => {
    const baseUrl = await startWithMiddleware(false);
    const response = await fetchWhenComputeReady(`${baseUrl}/mw-override`);

    expect(response.status).toBe(200);
    // Origin set x-powered-by; the middleware remove op takes effect.
    expect(response.headers.get("x-powered-by")).toBeNull();
    // Origin set cache-control; the middleware override wins.
    expect(response.headers.get("cache-control")).toBe("no-store");
    // Origin cookie is kept and the middleware cookie is appended.
    expect(response.headers.getSetCookie()).toEqual(["origin=1", "mw=1"]);
    // Untouched origin headers survive.
    expect(response.headers.get("x-origin")).toBe("echo");
  });

  it("adds middleware response headers to static responses too", async () => {
    const baseUrl = await startWithMiddleware(false);
    await fetchWhenComputeReady(`${baseUrl}/anything`);
    const response = await fetch(`${baseUrl}/static-page`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("static content");
    expect(response.headers.get("x-mw")).toBe("hit");
  });

  it("skips middleware for paths the matcher excludes", async () => {
    const baseUrl = await startWithMiddleware(false);
    const response = await fetchWhenComputeReady(`${baseUrl}/skip-mw`);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-mw")).toBeNull();
    expect(await response.text()).toContain("GET /skip-mw ");
  });

  it("forwards the request body to middleware and replays it to the origin", async () => {
    const baseUrl = await startWithMiddleware(true);
    await fetchWhenComputeReady(`${baseUrl}/anything`);

    const early = await fetch(`${baseUrl}/mw-body`, {
      method: "POST",
      body: "hello-mw",
    });
    expect(await early.text()).toBe("body=hello-mw");

    const passthrough = await fetch(`${baseUrl}/post-me`, {
      method: "POST",
      body: "hello-origin",
    });
    expect(await passthrough.text()).toContain(
      "POST /post-me injected=- body=hello-origin",
    );
  });

  it("keeps the request body intact for the origin when includeBody is false", async () => {
    const baseUrl = await startWithMiddleware(false);
    await fetchWhenComputeReady(`${baseUrl}/anything`);

    // Middleware ran (x-mw header) without the body, and the origin still
    // received the full body — the stream was not drained by the middleware hop.
    const response = await fetch(`${baseUrl}/post-me`, {
      method: "POST",
      body: "hello-origin",
    });
    expect(response.headers.get("x-mw")).toBe("hit");
    expect(await response.text()).toContain(
      "POST /post-me injected=- body=hello-origin",
    );

    // And a headers-only middleware call sees no body.
    const early = await fetch(`${baseUrl}/mw-body`, {
      method: "POST",
      body: "hello-mw",
    });
    expect(await early.text()).toBe("body=");
  });
});
