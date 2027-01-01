import { execFileSync } from "child_process";
import * as fs from "fs";
import * as http from "http";
import { createRequire } from "module";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  build,
  createBuilder,
  createServer,
  preview,
  type InlineConfig,
  type PreviewServer,
  type ViteDevServer,
} from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { amplify } from "../src/plugin.js";
import { allocatePort, runDeclaredServer } from "../src/server.js";

let root: string;
const running: Array<ViteDevServer | PreviewServer> = [];

function write(relativePath: string, content: string) {
  const absolute = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

function readManifest() {
  return JSON.parse(
    fs.readFileSync(
      path.join(root, ".amplify", "deployment-manifest.json"),
      "utf8",
    ),
  );
}

/** Staging or retire directories a finished build must never leave behind. */
function stagingLeftovers(): string[] {
  const temporary = (name: string) =>
    name.startsWith(".amplify-stage-") ||
    name.startsWith(".stage-") ||
    name.startsWith(".retire-");
  const inRoot = fs.readdirSync(root).filter(temporary);
  const amplifyDir = path.join(root, ".amplify");
  const inArtifact = fs.existsSync(amplifyDir)
    ? fs.readdirSync(amplifyDir).filter(temporary)
    : [];
  return [...inRoot, ...inArtifact];
}

/** Deployed files owned by any producer recorded under `environment`. */
function deployedByEnvironment(environment: string): string[] {
  const state = JSON.parse(
    fs.readFileSync(path.join(root, ".amplify", "server-assets.json"), "utf8"),
  ) as {
    producers: Record<string, { environment: string; deployed: string[] }>;
  };
  return Object.values(state.producers)
    .filter((producer) => producer.environment === environment)
    .flatMap((producer) => producer.deployed);
}

/**
 * Starts the packaged compute from `.amplify` under the hosted launcher
 * contract and fetches one route. A manifest existing is not enough: the
 * artifact must come up and answer.
 */
async function packagedComputeAnswer(
  route: string,
  init?: RequestInit,
): Promise<{ status: number; body: string; headers: Headers; port: number }> {
  const [name, compute] = Object.entries(readManifest().compute)[0] as [
    string,
    { directory: string; entrypoint: string },
  ];
  const cwd = path.join(root, ".amplify", compute.directory);
  const port = await allocatePort();
  const quiet = { info() {}, warn() {} };
  const child = await runDeclaredServer(
    root,
    { name, entrypoint: compute.entrypoint, routes: ["(packaged)"] },
    port,
    quiet,
    {
      entrypointOverride: path.join(cwd, compute.entrypoint),
      cwd,
      env: {
        AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`,
        AMPLIFY_APP_NAME: "local",
        AMPLIFY_ENVIRONMENT_NAME: "local",
        AMPLIFY_DEPLOYMENT_ID: "local",
      },
      omitEnv: ["VITEST", "VITEST_POOL_ID", "JEST_WORKER_ID"],
    },
  );
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      redirect: "manual",
      ...init,
    });
    return {
      status: res.status,
      body: await res.text(),
      headers: res.headers,
      port,
    };
  } finally {
    await child.stop();
  }
}

/**
 * The plugin is deliberately inert when vitest resolves a config for a dev
 * server (VITEST + command "serve"). These tests exercise real dev/preview
 * behavior, so they step outside that guard.
 */
async function withoutVitest<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.VITEST;
  delete process.env.VITEST;
  try {
    return await fn();
  } finally {
    if (saved !== undefined) process.env.VITEST = saved;
  }
}

function config(overrides: InlineConfig = {}): InlineConfig {
  return {
    root,
    logLevel: "error",
    configFile: false,
    plugins: [amplify()],
    ...overrides,
  };
}

function collectLogger(messages: string[]): InlineConfig["customLogger"] {
  const push = (message: string) => void messages.push(message);
  return {
    hasWarned: false,
    info: push,
    warn: push,
    warnOnce: push,
    error: push,
    clearScreen: () => {},
    hasErrorLogged: () => false,
  };
}

const SERVER_SOURCE = serverSource(1);

function serverSource(version: number, shutdownDelayMs = 0): string {
  return `import * as http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/api" || req.url?.startsWith("/api?") || req.url?.startsWith("/api/")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ api: true, version: ${version}, method: req.method, url: req.url }));
    return;
  }
  res.statusCode = 404;
  res.end("not an api route");
});
server.listen(process.env.PORT);
${
  shutdownDelayMs > 0
    ? `process.on("SIGTERM", () => setTimeout(() => process.exit(0), ${shutdownDelayMs}));`
    : ""
}
`;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-fullstack-"));
  write(
    "index.html",
    '<!doctype html><html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
  );
  write("src/main.js", 'console.log("app");\n');
  write("server.mjs", SERVER_SOURCE);
  write(
    "amplify.jsonc",
    `{
  // the api server fronting this site
  "servers": {
    "api": { "entrypoint": "server.mjs", "routes": ["/api"], },
  },
}
`,
  );
});

afterEach(async () => {
  for (const server of running.splice(0)) await server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("declared server composition", () => {
  it("builds a full-stack deployment from the amplify.jsonc servers block", async () => {
    await build(config());

    const manifest = readManifest();
    expect(manifest.routes[0]).toEqual({
      source: "^/api(?:/.*)?$",
      target: { kind: "compute", computeName: "api" },
      fallback: { kind: "compute", computeName: "api" },
    });
    expect(manifest.routes.at(-1).source).toBe("^/.*$");
    expect(manifest.compute.api).toMatchObject({ directory: "compute/api" });
    expect(
      fs.existsSync(path.join(root, ".amplify", "compute", "api", "index.js")),
    ).toBe(true);
  });

  it("rejects a declared server without routes", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs" } } }',
    );
    await expect(build(config())).rejects.toThrow(/routes/);
  });

  it("keeps the last complete artifact when the server contribution fails", async () => {
    // A build whose compute half cannot package (an API syntax error) must
    // not wipe `.amplify` first: that would leave new HTML with no manifest
    // and no compute, a partial artifact that can still be previewed or
    // uploaded. The contribution is assembled before the last complete
    // artifact is touched.
    await build(config());
    const manifestPath = path.join(
      root,
      ".amplify",
      "deployment-manifest.json",
    );
    const htmlPath = path.join(root, ".amplify", "static", "index.html");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const oldHtml = fs.readFileSync(htmlPath, "utf8");

    write("index.html", "<html><body>NEW SHELL</body></html>");
    write("server.mjs", "import http from 'node:http';\nconst = broken;\n");
    await expect(build(config())).rejects.toThrow();
    // The last complete artifact is intact (manifest, compute and the old
    // static bytes), and no staging directory is left behind.
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(
      fs.existsSync(path.join(root, ".amplify", "compute", "api", "index.js")),
    ).toBe(true);
    expect(fs.readFileSync(htmlPath, "utf8")).toBe(oldHtml);
    expect(
      fs
        .readdirSync(root)
        .filter((name) => name.startsWith(".amplify-contribute-")),
    ).toEqual([]);

    // Fixing the server releases the new shell on the next build.
    write("server.mjs", SERVER_SOURCE);
    await build(config());
    expect(fs.readFileSync(htmlPath, "utf8")).toContain("NEW SHELL");
    expect(fs.existsSync(manifestPath)).toBe(true);
  }, 120_000);

  it("packages a declared server's include list", async () => {
    write("data/catalog/fall.csv", "sku,qty\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"], "include": ["data/catalog"] } } }',
    );
    await build(config());
    expect(
      fs.existsSync(
        path.join(
          root,
          ".amplify",
          "compute",
          "api",
          "app",
          "data",
          "catalog",
          "fall.csv",
        ),
      ),
    ).toBe(true);
  });

  it("serves the declared server through vite dev", async () => {
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    const api = await fetch(`${url}api/hello`);
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ api: true, method: "GET" });

    const apiPost = await fetch(`${url}api/hello`, { method: "POST" });
    expect((await apiPost.json()).method).toBe("POST");

    // The deployed route matches the path alone, so a bare prefix with a
    // query string must reach the API locally too.
    const withQuery = await fetch(`${url}api?limit=1`);
    expect(await withQuery.json()).toMatchObject({ api: true });

    const home = await fetch(url);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("home");

    const notProxied = await fetch(`${url}apifoo`);
    expect(notProxied.headers.get("content-type")).toContain("text/html");
  }, 60_000);

  it("keeps vite's configured dev CORS on declared-prefix responses", async () => {
    const server = await withoutVitest(() =>
      createServer(
        config({
          server: {
            port: 0,
            cors: { origin: "http://partner.test", credentials: true },
          },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    // Vite's own CORS middleware must decorate the forwarded response and
    // answer the preflight, as it does for the native proxy.
    const api = await fetch(`${url}api/hello`, {
      headers: { origin: "http://partner.test" },
    });
    expect(api.status).toBe(200);
    expect(api.headers.get("access-control-allow-origin")).toBe(
      "http://partner.test",
    );
    expect(api.headers.get("access-control-allow-credentials")).toBe("true");

    const preflight = await fetch(`${url}api/hello`, {
      method: "OPTIONS",
      headers: {
        origin: "http://partner.test",
        "access-control-request-method": "POST",
      },
    });
    expect(preflight.status).toBeLessThan(300);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "http://partner.test",
    );
  }, 60_000);

  it("matches a trailing-slash route declaration like the deployed route", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api/"] } } }',
    );
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    const api = await fetch(`${url}api/items`);
    expect(await api.json()).toMatchObject({ api: true });
    const bare = await fetch(`${url}api`);
    expect(await bare.json()).toMatchObject({ api: true });
  }, 60_000);

  it("restarts the server after an edit even when shutdown is slow", async () => {
    write("server.mjs", serverSource(1, 650));
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    expect(await (await fetch(`${url}api/v`)).json()).toMatchObject({
      version: 1,
    });

    write("server.mjs", serverSource(2, 650));
    const deadline = Date.now() + 30_000;
    let version = 1;
    while (version !== 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        version = (await (await fetch(`${url}api/v`)).json()).version;
      } catch {
        // between processes, the proxy answers 502 or drops the socket
      }
    }
    expect(version).toBe(2);
  }, 60_000);

  it("leaves a middleware-mode dev server to the app that owns it", async () => {
    // Vite's SSR guide embeds Vite in the application's own HTTP server. When
    // that same entrypoint is the declared server, starting or proxying to a
    // second copy of it would double every startup effect.
    const server = await withoutVitest(() =>
      createServer(config({ server: { middlewareMode: true } })),
    );
    expect(server.config.server.proxy ?? {}).toEqual({});
    await server.close();
  }, 60_000);

  it("serves the declared server through vite preview", async () => {
    await build(config());
    const server = await withoutVitest(() =>
      preview(config({ preview: { port: 0 } })),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];

    const api = await fetch(`${url}api/hello`);
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ api: true });

    const home = await fetch(url);
    expect(await home.text()).toContain("home");
  }, 60_000);

  it("keeps the user's server.proxy rules inherited by vite preview", async () => {
    const upstream = http.createServer((_req, res) => res.end("upstream"));
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const upstreamPort = (upstream.address() as { port: number }).port;
    try {
      await build(config());
      const server = await withoutVitest(() =>
        preview(
          config({
            preview: { port: 0 },
            server: {
              proxy: { "/external": `http://127.0.0.1:${upstreamPort}` },
            },
          }),
        ),
      );
      running.push(server);
      const url = server.resolvedUrls!.local[0];

      // preview falls back to server.proxy when preview.proxy is undeclared,
      // so injecting ours must not shadow that fallback.
      expect(await (await fetch(`${url}external`)).text()).toBe("upstream");
      expect(await (await fetch(`${url}api/hello`)).json()).toMatchObject({
        api: true,
      });
    } finally {
      upstream.close();
    }
  }, 60_000);

  it("stays inert under vitest for any mode", async () => {
    for (const mode of ["test", "ci"]) {
      const server = await createServer(config({ mode, server: { port: 0 } }));
      running.push(server);
      await server.listen();
      expect(server.config.server.proxy ?? {}).toEqual({});
    }
  }, 60_000);

  it("packages the server for an ordinary vite build --mode test", async () => {
    const saved = process.env.VITEST;
    delete process.env.VITEST;
    try {
      await build(config({ mode: "test" }));
    } finally {
      process.env.VITEST = saved;
    }
    const manifest = readManifest();
    expect(manifest.compute.api).toMatchObject({ directory: "compute/api" });
    expect(manifest.routes[0].target).toEqual({
      kind: "compute",
      computeName: "api",
    });
  }, 60_000);

  it("finds amplify.jsonc at the project root when vite's root is a subdirectory", async () => {
    write("package.json", '{ "name": "fixture", "private": true }\n');
    // Even a nested package marker must not hide the parent Amplify config.
    write("client/package.json", '{ "name": "frontend", "private": true }\n');
    fs.mkdirSync(path.join(root, "client", "src"), { recursive: true });
    for (const file of ["index.html", "src/main.js"]) {
      fs.renameSync(path.join(root, file), path.join(root, "client", file));
    }
    await build(
      config({ root: path.join(root, "client"), build: { outDir: "../dist" } }),
    );

    const manifest = readManifest();
    expect(manifest.compute.api).toMatchObject({ directory: "compute/api" });
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "index.html")),
    ).toBe(true);
    expect(fs.existsSync(path.join(root, "client", ".amplify"))).toBe(false);
  }, 60_000);

  it("brings the api up when a compiler writes the entrypoint after dev starts", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/server/api.mjs", "routes": ["/api"] } } }',
    );
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    // The compiler has not produced the entrypoint yet.
    await expect(
      fetch(`${url}api/hello`).then((res) => res.status),
    ).resolves.toBeGreaterThanOrEqual(500);

    // Inside the default outDir, which Vite's own watcher ignores.
    write("dist/server/api.mjs", SERVER_SOURCE);
    const deadline = Date.now() + 30_000;
    let status = 0;
    while (status !== 200 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        status = (await fetch(`${url}api/hello`)).status;
      } catch {
        // the proxy may drop the socket between attempts
      }
    }
    expect(status).toBe(200);
  }, 60_000);

  it("changes nothing when no server is declared", async () => {
    fs.rmSync(path.join(root, "amplify.jsonc"));
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    expect(server.config.server.proxy ?? {}).toEqual({});

    await build(config());
    expect(readManifest().compute).toEqual({});
  }, 60_000);
});

describe("page server (routes ['/']) and build completion", () => {
  const PAGE_SERVER = `import * as http from "node:http";
http
  .createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<!doctype html><html><body>RENDERED " + req.url + "</body></html>");
  })
  .listen(process.env.PORT);
`;

  it("keeps assets static and sends remaining pages to the renderer", async () => {
    write("page-server.mjs", PAGE_SERVER);
    write(
      "amplify.jsonc",
      '{ "servers": { "pages": { "entrypoint": "page-server.mjs", "routes": ["/"] } } }',
    );
    await build(config());

    const manifest = readManifest();
    const sources = manifest.routes.map(
      (route: { source: string }) => route.source,
    );
    // The renderer owns every remaining request, after the asset routes.
    expect(manifest.routes.at(-1)).toMatchObject({
      source: "^/.*$",
      target: { kind: "compute", computeName: "pages" },
    });
    expect(sources.some((s: string) => s.startsWith("^/assets/"))).toBe(true);
    // html is the renderer's template, not a static page.
    expect(sources).not.toContain("^/index\\.html$");
    expect(sources).not.toContain("^/favicon\\.ico$");
    const assetRoute = manifest.routes.find((route: { source: string }) =>
      route.source.startsWith("^/assets/"),
    );
    expect(assetRoute.target.kind).toBe("static");
  }, 60_000);

  it("serves vite's own modules and files in dev, pages from the renderer", async () => {
    write("page-server.mjs", PAGE_SERVER);
    write(
      "amplify.jsonc",
      '{ "servers": { "pages": { "entrypoint": "page-server.mjs", "routes": ["/"] } } }',
    );
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    const page = await fetch(`${url}products/42`);
    expect(await page.text()).toContain("RENDERED /products/42");

    const module = await fetch(`${url}src/main.js`);
    expect(module.status).toBe(200);
    expect(await module.text()).toContain("app");

    const viteClient = await fetch(`${url}@vite/client`);
    expect(viteClient.status).toBe(200);
  }, 60_000);

  it("completes a withheld deployment when the server build runs later", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/server/api.mjs", "routes": ["/api"] } } }',
    );
    write("src-server/api.mjs", SERVER_SOURCE);
    // Client first: the compiled entrypoint does not exist yet.
    await build(config());
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "index.html")),
    ).toBe(true);

    // The separate server build completes the deployment.
    await build(
      config({
        build: {
          ssr: path.join(root, "src-server", "api.mjs"),
          outDir: "dist/server",
          rollupOptions: { output: { entryFileNames: "api.mjs" } },
        },
      }),
    );
    const manifest = readManifest();
    expect(manifest.compute.api).toMatchObject({ directory: "compute/api" });
    expect(manifest.routes[0].target).toEqual({
      kind: "compute",
      computeName: "api",
    });
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
      ),
    ).toBe(false);
  }, 60_000);

  it("repackages a fresher server from a later server-only build", async () => {
    write("amplify.jsonc", AMPLIFY_JSONC_DIST_API);
    write("src-server/api.mjs", serverSource(1));
    await build(serverBuild());
    // Sibling output directories, as Vite's SSR guide lays them out. A
    // client build into plain dist/ would erase dist/server.
    await build(config({ build: { outDir: "dist/client" } }));
    expect(packagedApi()).toContain("version: 1");

    write("src-server/api.mjs", serverSource(2));
    await build(serverBuild());
    expect(packagedApi()).toContain("version: 2");
    expect(readManifest().compute.api).toMatchObject({
      directory: "compute/api",
    });
  }, 60_000);

  it("previews the packaged server, not the project tree", async () => {
    await build(config());
    // Edit the source after packaging. Preview must still answer from the
    // deployable artifact.
    write("server.mjs", serverSource(9));
    const server = await withoutVitest(() =>
      preview(config({ preview: { port: 0 } })),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];
    const api = await fetch(`${url}api/hello`);
    expect(await api.json()).toMatchObject({ version: 1 });
  }, 60_000);

  const AMPLIFY_JSONC_DIST_API =
    '{ "servers": { "api": { "entrypoint": "dist/server/api.mjs", "routes": ["/api"] } } }';
  const serverBuild = () =>
    config({
      build: {
        ssr: path.join(root, "src-server", "api.mjs"),
        outDir: "dist/server",
        rollupOptions: { output: { entryFileNames: "api.mjs" } },
      },
    });
  const packagedApi = () =>
    fs.readFileSync(
      path.join(
        root,
        ".amplify",
        "compute",
        "api",
        "app",
        "dist",
        "server",
        "api.mjs",
      ),
      "utf8",
    );
});

describe("amplify.jsonc live reload", () => {
  it("restarts vite and serves the new prefixes when the declaration changes", async () => {
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    expect((await fetch(`${url}api/hello`)).status).toBe(200);

    // fs.watchFile polls, and a different mtime on real content change
    // restarts.
    await new Promise((resolve) => setTimeout(resolve, 400));
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/backend"] } } }',
    );
    const deadline = Date.now() + 30_000;
    let body = "";
    // The fixture server answers /api only, so a request that reaches it
    // through the new prefix gets the server's own 404 body. That body shows
    // the proxy moved with the declaration, which a fallback-served index
    // would hide.
    while (!body.includes("not an api route") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        body = await (await fetch(`${url}backend/x`)).text();
      } catch {
        // vite is restarting
      }
    }
    expect(body).toContain("not an api route");
  }, 60_000);
});

describe("page server under a subpath base", () => {
  const ECHO_SERVER = `import * as http from "node:http";
http
  .createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<!doctype html><html><body>RENDERED " + req.method + " " + req.url + "</body></html>");
  })
  .listen(process.env.PORT);
`;

  beforeEach(() => {
    write("page-server.mjs", ECHO_SERVER);
    write(
      "amplify.jsonc",
      '{ "servers": { "pages": { "entrypoint": "page-server.mjs", "routes": ["/"] } } }',
    );
    write("public/plain.txt", "plain contents");
    write(
      "public/terms.html",
      "<!doctype html><html><body>static terms</body></html>",
    );
  });

  it("keeps vite's modules, public files and real assets in dev and renders pages", async () => {
    const server = await withoutVitest(() =>
      createServer(config({ base: "/shop/", server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    // resolvedUrls already carry the base.
    const url = server.resolvedUrls!.local[0];

    expect(await (await fetch(`${url}products/42`)).text()).toContain(
      "RENDERED GET /shop/products/42",
    );
    expect((await fetch(`${url}src/main.js`)).status).toBe(200);
    expect((await fetch(`${url}@vite/client`)).status).toBe(200);
    expect(await (await fetch(`${url}plain.txt`)).text()).toBe(
      "plain contents",
    );
    // An application route that merely looks like a Vite internal.
    expect(await (await fetch(`${url}@author`)).text()).toContain(
      "RENDERED GET /shop/@author",
    );
    // The renderer answers POST and the built template's own URL.
    const post = await fetch(url, { method: "POST" });
    expect(await post.text()).toContain("RENDERED POST /shop/");
  }, 60_000);

  it("previews by the manifest: assets and public html static, the rest rendered", async () => {
    await build(config({ base: "/shop/" }));
    const manifest = readManifest();
    expect(manifest.routes.at(-1)).toMatchObject({
      source: "^/.*$",
      target: { kind: "compute", computeName: "pages" },
    });
    // publicDir html keeps a static route, and the built template has none.
    const sources = manifest.routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/shop/terms\\.html$");
    expect(sources).not.toContain("^/shop/index\\.html$");

    const server = await withoutVitest(() =>
      preview(config({ base: "/shop/", preview: { port: 0 } })),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];

    const assetFile = fs
      .readdirSync(path.join(root, "dist", "assets"))
      .find((name) => name.endsWith(".js"))!;
    const asset = await fetch(`${url}assets/${assetFile}`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("app");

    expect(await (await fetch(`${url}plain.txt`)).text()).toBe(
      "plain contents",
    );
    expect(await (await fetch(`${url}terms.html`)).text()).toContain(
      "static terms",
    );
    expect(await (await fetch(`${url}products/42`)).text()).toContain(
      "RENDERED GET /shop/products/42",
    );
    // The built template is the renderer's, as deployed.
    expect(await (await fetch(`${url}index.html`)).text()).toContain(
      "RENDERED GET /shop/index.html",
    );
  }, 60_000);
});

describe("preview follows the packaged manifest", () => {
  it("routes by what was built, not by an edited declaration", async () => {
    await build(config());
    // Repoint the declaration without rebuilding. The deployable artifact
    // still answers /api, and /next has no backend in it.
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/next"] } } }',
    );
    const server = await withoutVitest(() =>
      preview(config({ preview: { port: 0 } })),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];

    const api = await fetch(`${url}api/hello`);
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ api: true });

    const next = await fetch(`${url}next/x`);
    expect(next.headers.get("content-type")).toContain("text/html");
  }, 60_000);
});

describe("dev reacts to the declaration appearing and disappearing", () => {
  it("brings the first declared server up and takes a deleted one down", async () => {
    fs.rmSync(path.join(root, "amplify.jsonc"));
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    expect(
      (await fetch(`${url}api/hello`)).headers.get("content-type"),
    ).toContain("text/html");

    // Declaring the first server must register it without a manual restart.
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    let contentType = "";
    let deadline = Date.now() + 30_000;
    while (!contentType.includes("json") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        contentType =
          (await fetch(`${url}api/hello`)).headers.get("content-type") ?? "";
      } catch {
        // vite is restarting
      }
    }
    expect(contentType).toContain("json");

    // Deleting the declaration takes the server out of dev the same way.
    fs.rmSync(path.join(root, "amplify.jsonc"));
    deadline = Date.now() + 30_000;
    while (!contentType.includes("text/html") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        contentType =
          (await fetch(`${url}api/hello`)).headers.get("content-type") ?? "";
      } catch {
        // vite is restarting
      }
    }
    expect(contentType).toContain("text/html");
  }, 90_000);

  it("leaves the application's own watchFile listeners attached", async () => {
    const watched = path.join(root, "amplify.jsonc");
    let observed = 0;
    const listener = (current: fs.Stats, previous: fs.Stats) => {
      if (current.mtimeMs !== previous.mtimeMs) observed++;
    };
    fs.watchFile(watched, { interval: 100 }, listener);
    try {
      const server = await withoutVitest(() =>
        createServer(config({ server: { port: 0 } })),
      );
      await server.listen();
      await server.close();

      await new Promise((resolve) => setTimeout(resolve, 150));
      write("amplify.jsonc", fs.readFileSync(watched, "utf8") + "\n");
      const deadline = Date.now() + 10_000;
      while (observed === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(observed).toBeGreaterThan(0);
    } finally {
      fs.unwatchFile(watched, listener);
    }
  }, 60_000);
});

describe("unresolvable server imports withhold the deployment", () => {
  beforeEach(() => {
    write(
      "server-wrapper.mjs",
      `import { render } from "./dist/renderer/entry-server.js";
import * as http from "node:http";
http.createServer((req, res) => res.end(render(req.url))).listen(process.env.PORT);
`,
    );
    write(
      "src-server/entry-server.js",
      'export function render(url) { return "RENDERED " + url; }\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "pages": { "entrypoint": "server-wrapper.mjs", "routes": ["/"] } } }',
    );
  });

  const rendererBuild = (outDir: string) =>
    config({
      build: {
        ssr: path.join(root, "src-server", "entry-server.js"),
        outDir,
        rollupOptions: { output: { entryFileNames: "entry-server.js" } },
      },
    });

  it("defers while the wrapper's static import is missing, completes when built", async () => {
    // The wrapper exists, but its renderer import resolves to nothing, so the
    // packaged server would 502 on arrival.
    await build(config({ build: { outDir: "dist/client" } }));
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
      ),
    ).toBe(true);

    // A server-side build that still does not produce the import stays
    // withheld.
    await build(rendererBuild("dist/elsewhere"));
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);

    // The build that writes the imported file completes the deployment.
    await build(rendererBuild("dist/renderer"));
    const manifest = readManifest();
    expect(manifest.compute.pages).toMatchObject({
      directory: "compute/pages",
    });
    expect(manifest.routes.at(-1)).toMatchObject({
      source: "^/.*$",
      target: { kind: "compute", computeName: "pages" },
    });
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
      ),
    ).toBe(false);
  }, 60_000);
});

describe("server role changes between builds", () => {
  it("withholds after an ssr-only rebuild under the new role until the client replans", async () => {
    await build(config());
    expect(readManifest().routes[0].source).toBe("^/api(?:/.*)?$");

    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    // A server-side-only rebuild cannot reuse the static plan made for the
    // API role (its spa catch-all would shadow the page server).
    await build(
      config({
        build: {
          ssr: path.join(root, "server.mjs"),
          outDir: "dist/server",
        },
      }),
    );
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);

    await build(config({ build: { outDir: "dist/client" } }));
    const manifest = readManifest();
    expect(manifest.routes.at(-1)).toMatchObject({
      source: "^/.*$",
      target: { kind: "compute", computeName: "api" },
    });
    const rewrites = manifest.routes.filter(
      (route: { target?: { kind?: string } }) =>
        route.target?.kind === "rewrite",
    );
    expect(rewrites).toEqual([]);
  }, 60_000);
});

describe("server-build emitted assets join the static half", () => {
  const emitAssetPlugin = {
    name: "emit-asset",
    generateBundle() {
      (this as unknown as { emitFile(file: object): void }).emitFile({
        type: "asset",
        name: "hero.svg",
        source: "<svg>hero</svg>",
      });
    },
  };
  const ssrBuild = () =>
    config({
      plugins: [amplify(), emitAssetPlugin],
      build: {
        ssr: path.join(root, "server.mjs"),
        outDir: "dist/server",
      },
    });

  function heroState() {
    const staticDir = path.join(root, ".amplify", "static", "assets");
    const file = fs.existsSync(staticDir)
      ? fs.readdirSync(staticDir).find((name) => name.startsWith("hero-"))
      : undefined;
    if (!file) return null;
    const manifest = readManifest();
    const route = manifest.routes.find((candidate: { source: string }) =>
      candidate.source.includes("hero-"),
    );
    return { file, route };
  }

  it("copies them in when the server build runs after the client", async () => {
    await build(config({ build: { outDir: "dist/client" } }));
    await build(ssrBuild());
    const state = heroState();
    expect(state).not.toBeNull();
    expect(state!.route.target).toMatchObject({ kind: "static" });
  }, 60_000);

  it("remembers them for a client build that runs after the server build", async () => {
    await build(ssrBuild());
    await build(config({ build: { outDir: "dist/client" } }));
    const state = heroState();
    expect(state).not.toBeNull();
  }, 60_000);
});

describe("production header rules", () => {
  it("composes headers routes first and applies cacheControl overrides", async () => {
    write("public/runtime-config.json", '{ "flag": true }\n');
    await build(
      config({
        plugins: [
          amplify({
            headers: [
              {
                path: "/**",
                headers: {
                  "Content-Security-Policy": "frame-ancestors 'none'",
                },
              },
              { path: "/runtime-config.json", cacheControl: "no-store" },
            ],
          }),
        ],
      }),
    );
    const manifest = readManifest();
    expect(manifest.routes[0]).toMatchObject({
      source: "^/.*$",
      target: { kind: "headers" },
      headers: { "Content-Security-Policy": "frame-ancestors 'none'" },
    });
    // Ahead of the compute prefixes, so API responses carry them too.
    expect(manifest.routes[1].source).toBe("^/api(?:/.*)?$");
    const override = manifest.routes.find(
      (route: { source: string }) =>
        route.source === "^/runtime-config\\.json$",
    );
    expect(override.target).toEqual({
      kind: "static",
      cacheControl: "no-store",
    });
  }, 60_000);

  it("rejects a rule without a leading slash or without any effect", () => {
    expect(() => amplify({ headers: [{ path: "docs" }] })).toThrow(/start/);
    expect(() => amplify({ headers: [{ path: "/docs" }] })).toThrow(/neither/);
  });
});

describe("server-emitted asset lifecycle across rebuilds", () => {
  const API_JSONC =
    '{ "servers": { "api": { "entrypoint": "dist/server/api.mjs", "routes": ["/api"] } } }';
  const brandEmitter = {
    name: "emit-brand",
    generateBundle() {
      const self = this as unknown as {
        emitFile(file: object): void;
      };
      const sourcePath = path.join(root, "brand-src.txt");
      if (!fs.existsSync(sourcePath)) return;
      self.emitFile({
        type: "asset",
        fileName: "media/brand.svg",
        source: fs.readFileSync(sourcePath, "utf8"),
      });
    },
  };
  const ssrBuild = () =>
    config({
      plugins: [amplify(), brandEmitter],
      build: {
        ssr: path.join(root, "src-server", "api.mjs"),
        outDir: "dist/server",
        rollupOptions: { output: { entryFileNames: "api.mjs" } },
      },
    });
  const clientBuild = () => config({ build: { outDir: "dist/client" } });
  const staticBrand = () =>
    path.join(root, ".amplify", "static", "media", "brand.svg");

  beforeEach(() => {
    write("amplify.jsonc", API_JSONC);
    write("src-server/api.mjs", SERVER_SOURCE);
  });

  it("replaces stale bytes and retires removed assets across warm rebuilds", async () => {
    write("brand-src.txt", "<svg>v1</svg>");
    await build(clientBuild());
    await build(ssrBuild());
    expect(fs.readFileSync(staticBrand(), "utf8")).toBe("<svg>v1</svg>");

    // Warm rebuild: the client pass copies the last build's server output,
    // and the server pass must still land the new bytes.
    write("brand-src.txt", "<svg>v2</svg>");
    await build(clientBuild());
    await build(ssrBuild());
    expect(fs.readFileSync(staticBrand(), "utf8")).toBe("<svg>v2</svg>");
    const brandRoutes = readManifest().routes.filter(
      (route: { source: string }) => route.source.includes("brand"),
    );
    expect(brandRoutes).toHaveLength(1);

    // The asset disappears from the server build: it must leave the
    // deployment on an SSR-only rebuild.
    fs.rmSync(path.join(root, "brand-src.txt"));
    await build(ssrBuild());
    expect(fs.existsSync(staticBrand())).toBe(false);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("brand"),
      ),
    ).toBe(false);
  }, 60_000);

  it("merges the assets of every server output, not only the last one", async () => {
    const twoOutputEmitter = {
      name: "emit-two",
      generateBundle(options: { entryFileNames?: unknown }) {
        const dir = String(options.entryFileNames ?? "").includes("second")
          ? "second"
          : "primary";
        (this as unknown as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: `${dir}/banner.svg`,
          source: `<svg>${dir}</svg>`,
        });
      },
    };
    await build(clientBuild());
    await build(
      config({
        plugins: [amplify(), twoOutputEmitter],
        build: {
          ssr: path.join(root, "src-server", "api.mjs"),
          outDir: "dist/server",
          rollupOptions: {
            output: [
              { entryFileNames: "api.mjs" },
              { entryFileNames: "second/api.mjs" },
            ],
          },
        },
      }),
    );
    const staticDir = path.join(root, ".amplify", "static");
    expect(fs.existsSync(path.join(staticDir, "primary", "banner.svg"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(staticDir, "second", "banner.svg"))).toBe(
      true,
    );
  }, 60_000);

  it("keeps server-build metadata out of the deployment", async () => {
    write("brand-src.txt", "<svg>v1</svg>");
    await build(clientBuild());
    await build(
      config({
        plugins: [amplify(), brandEmitter],
        build: {
          ssr: path.join(root, "src-server", "api.mjs"),
          outDir: "dist/server",
          manifest: "ssr-metadata.json",
          ssrManifest: true,
          rollupOptions: { output: { entryFileNames: "api.mjs" } },
        },
      }),
    );
    const staticDir = path.join(root, ".amplify", "static");
    expect(fs.existsSync(path.join(staticDir, "media", "brand.svg"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(staticDir, "ssr-metadata.json"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(staticDir, ".vite"))).toBe(false);
  }, 60_000);

  it("applies a cacheControl override to a server-emitted asset in either order", async () => {
    write("brand-src.txt", "<svg>v1</svg>");
    const withRule = (base: ReturnType<typeof config>) => ({
      ...base,
      plugins: (base.plugins ?? []).flat().map((plugin) =>
        (plugin as { name?: string }).name === "amplify"
          ? amplify({
              headers: [
                {
                  path: "/media/brand.svg",
                  headers: { "X-SSR-Asset": "yes" },
                  cacheControl: "private, no-store, no-transform",
                },
              ],
            })
          : plugin,
      ),
    });
    await build(withRule(clientBuild()));
    await build(withRule(ssrBuild()));
    const manifest = readManifest();
    const brand = manifest.routes.find(
      (route: { source: string; target: { kind: string } }) =>
        route.source.includes("brand") && route.target.kind === "static",
    );
    expect(brand.target).toEqual({
      kind: "static",
      cacheControl: "private, no-store, no-transform",
    });
    // The ordinary header rides along as its own headers route.
    expect(manifest.routes[0]).toMatchObject({
      target: { kind: "headers" },
      headers: { "X-SSR-Asset": "yes" },
    });
  }, 60_000);

  it("ships the ssr assets when client and server builds use separate caches", async () => {
    write("brand-src.txt", "<svg>split-cache</svg>");
    // Renderer first, each build with its own cacheDir (`cacheDir` keyed by
    // isSsrBuild): the inventory must not live in either cache.
    await build({
      ...ssrBuild(),
      cacheDir: path.join(root, "cache-ssr"),
    });
    await build({
      ...clientBuild(),
      cacheDir: path.join(root, "cache-client"),
    });
    expect(fs.readFileSync(staticBrand(), "utf8")).toBe(
      "<svg>split-cache</svg>",
    );
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("brand"),
      ),
    ).toBe(true);
  }, 60_000);

  it("replaces stale bytes after the dependency cache is wiped (npm ci)", async () => {
    write("brand-src.txt", "<svg>before-ci</svg>");
    const cacheDir = path.join(root, "the-cache");
    await build({ ...clientBuild(), cacheDir });
    await build({ ...ssrBuild(), cacheDir });
    expect(fs.readFileSync(staticBrand(), "utf8")).toBe("<svg>before-ci</svg>");

    // A fresh install clears every dependency cache, and ownership must
    // survive it.
    fs.rmSync(cacheDir, { recursive: true, force: true });
    write("brand-src.txt", "<svg>after-ci</svg>");
    await build({ ...ssrBuild(), cacheDir });
    expect(fs.readFileSync(staticBrand(), "utf8")).toBe("<svg>after-ci</svg>");
  }, 60_000);

  it("keeps two apps sharing one cacheDir from trading inventories", async () => {
    const sharedCache = path.join(root, "shared-cache");
    write("brand-src.txt", "<svg>app-one</svg>");
    await build({ ...ssrBuild(), cacheDir: sharedCache });
    await build({ ...clientBuild(), cacheDir: sharedCache });
    expect(fs.existsSync(staticBrand())).toBe(true);

    const otherRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "adapter-vite-app2-"),
    );
    try {
      const writeOther = (relative: string, content: string) => {
        const absolute = path.join(otherRoot, relative);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, content);
      };
      writeOther("index.html", "<!doctype html><html><body>two</body></html>");
      writeOther("server.mjs", SERVER_SOURCE);
      writeOther(
        "amplify.jsonc",
        '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
      );
      await build({
        root: otherRoot,
        logLevel: "error",
        configFile: false,
        plugins: [amplify()],
        cacheDir: sharedCache,
      });
      const otherManifest = JSON.parse(
        fs.readFileSync(
          path.join(otherRoot, ".amplify", "deployment-manifest.json"),
          "utf8",
        ),
      );
      expect(
        otherManifest.routes.some((route: { source: string }) =>
          route.source.includes("brand"),
        ),
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(otherRoot, ".amplify", "static", "media", "brand.svg"),
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(otherRoot, { recursive: true, force: true });
    }
  }, 60_000);

  // Two server environments that can emit the same content-hashed file. A
  // flag file per environment controls whether it emits.
  const logo = {
    name: "emit-shared-logo",
    generateBundle() {
      const environment = (this as { environment?: { name?: string } })
        .environment?.name;
      if (!fs.existsSync(path.join(root, `emit-logo-${environment}`))) {
        return;
      }
      (this as unknown as { emitFile(file: object): void }).emitFile({
        type: "asset",
        fileName: "media/logo-shared.svg",
        source: "<svg>shared</svg>",
      });
    },
  };
  const serverEnvironment = (outDir: string) => ({
    consumer: "server" as const,
    build: {
      ssr: true,
      outDir,
      rollupOptions: {
        input: { web: path.join(root, "src-server", "web.mjs") },
        output: { entryFileNames: "[name].mjs" },
      },
    },
  });
  const twoServerConfig = (order: string[], environments?: string[]) =>
    config({
      plugins: [amplify(), logo],
      environments: Object.fromEntries([
        ["client", { build: { outDir: "dist/client" } }],
        ...(environments ?? ["ssr", "prerender"]).map((name) => [
          name,
          serverEnvironment(name === "ssr" ? "dist/server" : `dist/${name}`),
        ]),
      ]),
      builder: {
        sharedPlugins: true,
        async buildApp(api) {
          for (const name of order) {
            await api.build(api.environments[name]);
          }
        },
      },
    });
  const sharedLogo = () =>
    path.join(root, ".amplify", "static", "media", "logo-shared.svg");
  const declareWeb = () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "dist/server/web.mjs", "routes": ["/api"] } } }',
    );
    write("src-server/web.mjs", SERVER_SOURCE);
  };

  it("retires a shared asset only when no environment still emits it", async () => {
    declareWeb();
    write("emit-logo-ssr", "");
    write("emit-logo-prerender", "");
    await (
      await createBuilder(twoServerConfig(["ssr", "prerender", "client"]))
    ).buildApp();
    expect(fs.existsSync(sharedLogo())).toBe(true);

    // The ssr environment stops emitting the logo, but prerender still does.
    fs.rmSync(path.join(root, "emit-logo-ssr"));
    const builder = await createBuilder(
      twoServerConfig(["ssr", "prerender", "client"]),
    );
    await builder.build(builder.environments.ssr);
    expect(fs.existsSync(sharedLogo())).toBe(true);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("logo-shared"),
      ),
    ).toBe(true);
    expect(deployedByEnvironment("prerender")).toContain(
      "media/logo-shared.svg",
    );
    expect(deployedByEnvironment("ssr")).not.toContain("media/logo-shared.svg");
  }, 120_000);

  it("co-claims a file a later environment meets already deployed", async () => {
    declareWeb();
    write("emit-logo-ssr", "");
    write("emit-logo-prerender", "");
    // ssr deposits the file via the client emit, and prerender builds last
    // and finds it already on disk. prerender must still become an owner, or
    // ssr's later removal would delete a file prerender still serves.
    await (
      await createBuilder(twoServerConfig(["ssr", "client", "prerender"]))
    ).buildApp();
    expect(fs.existsSync(sharedLogo())).toBe(true);

    fs.rmSync(path.join(root, "emit-logo-ssr"));
    const builder = await createBuilder(
      twoServerConfig(["ssr", "client", "prerender"]),
    );
    await builder.build(builder.environments.ssr);
    expect(fs.existsSync(sharedLogo())).toBe(true);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("logo-shared"),
      ),
    ).toBe(true);
    expect(deployedByEnvironment("prerender")).toContain(
      "media/logo-shared.svg",
    );
  }, 120_000);

  it("stops shipping assets of an environment removed from the config", async () => {
    declareWeb();
    write("emit-logo-prerender", "");
    await (
      await createBuilder(twoServerConfig(["ssr", "prerender", "client"]))
    ).buildApp();
    expect(fs.existsSync(sharedLogo())).toBe(true);

    // The prerender environment is gone from the config. Its old output
    // directory still holds the file, but no build produces it.
    await (
      await createBuilder(twoServerConfig(["ssr", "client"], ["ssr"]))
    ).buildApp();
    expect(fs.existsSync(sharedLogo())).toBe(false);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("logo-shared"),
      ),
    ).toBe(false);
  }, 120_000);

  it("resolves recorded outputs in the workspace being built after a move", async () => {
    write("brand-src.txt", "<svg>CHECKOUT_A</svg>");
    await build(ssrBuild());
    const moved = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-moved-"));
    fs.cpSync(root, moved, { recursive: true });
    const original = root;
    root = moved;
    // The recording workspace is deleted, so only a project-relative
    // inventory can still find the bytes.
    fs.rmSync(original, { recursive: true, force: true });
    await build(clientBuild());
    expect(fs.readFileSync(staticBrand(), "utf8")).toBe(
      "<svg>CHECKOUT_A</svg>",
    );
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("brand"),
      ),
    ).toBe(true);
  }, 60_000);

  it("names a recorded asset missing from its build output", async () => {
    write("brand-src.txt", "<svg>v1</svg>");
    await build(ssrBuild());
    fs.rmSync(path.join(root, "dist", "server", "media", "brand.svg"));
    const warnings: string[] = [];
    await build({ ...clientBuild(), customLogger: collectLogger(warnings) });
    expect(warnings.join("\n")).toContain(
      "missing from its build output: media/brand.svg",
    );
    expect(fs.existsSync(staticBrand())).toBe(false);
  }, 60_000);
});

describe("import resolution follows Node ESM in real builds", () => {
  it("withholds an extensionless import and accepts a query-suffixed one", async () => {
    write("lib/render.mjs", "export const render = () => 'x';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "pages": { "entrypoint": "wrapper.mjs", "routes": ["/"] } } }',
    );
    // Node would fail this import at startup even though lib/render.mjs
    // exists, so packaging it would deploy a 502.
    write(
      "wrapper.mjs",
      `import { render } from "./lib/render";
import * as http from "node:http";
http.createServer((req, res) => res.end(render())).listen(process.env.PORT);
`,
    );
    await build(config({ build: { outDir: "dist/client" } }));
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);

    // The URL form Node accepts must package.
    write(
      "wrapper.mjs",
      `import { render } from "./lib/render.mjs?v=1";
import * as http from "node:http";
http.createServer((req, res) => res.end(render())).listen(process.env.PORT);
`,
    );
    await build(config({ build: { outDir: "dist/client" } }));
    expect(readManifest().compute.pages).toMatchObject({
      directory: "compute/pages",
    });
  }, 60_000);
});

describe("the packaged compute starts and answers", () => {
  const serverOn = (body: string) =>
    `import * as http from "node:http";
http.createServer((req, res) => res.end(${body})).listen(process.env.PORT);
`;

  it("packages a renderer imported with a query suffix", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "wrapper.mjs", "routes": ["/api"] } } }',
    );
    write("lib/render.mjs", "export const render = () => 'QUERY_IMPORT_OK';\n");
    write(
      "wrapper.mjs",
      `import { render } from "./lib/render.mjs?revision=release";\n${serverOn("render()")}`,
    );
    await build(config({ build: { outDir: "dist/client" } }));
    const answer = await packagedComputeAnswer("/api");
    expect(answer.status).toBe(200);
    expect(answer.body).toBe("QUERY_IMPORT_OK");
  }, 60_000);

  it("packages a percent-encoded relative import at its decoded path", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "wrapper.mjs", "routes": ["/api"] } } }',
    );
    write("parts/sales tax.mjs", "export const tax = 'TAX_OK';\n");
    write(
      "wrapper.mjs",
      `import { tax } from "./parts/sales%20tax.mjs";\n${serverOn("tax")}`,
    );
    await build(config({ build: { outDir: "dist/client" } }));
    const answer = await packagedComputeAnswer("/api");
    expect(answer.status).toBe(200);
    expect(answer.body).toBe("TAX_OK");
  }, 60_000);

  it("packages a module whose only imports are top-level await import()", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "tla.mjs", "routes": ["/api"] } } }',
    );
    write("handler.mjs", "export const answer = () => 'TLA_READY';\n");
    write(
      "tla.mjs",
      `const http = await import("node:http");
const { answer } = await import("./handler.mjs");
http.createServer((req, res) => res.end(answer())).listen(process.env.PORT);
`,
    );
    await build(config({ build: { outDir: "dist/client" } }));
    const answer = await packagedComputeAnswer("/api");
    expect(answer.status).toBe(200);
    expect(answer.body).toBe("TLA_READY");
  }, 60_000);
});

describe("preview serves the built deployment, whatever the current tree says", () => {
  it("keeps serving the packaged server after its declaration is removed", async () => {
    await build(config());
    write("amplify.jsonc", "{}\n");
    const server = await withoutVitest(() =>
      preview(config({ preview: { port: 0 } })),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];
    const api = await fetch(`${url}api/hello`);
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ api: true, version: 1 });
  }, 60_000);

  it("never spawns an unbuilt rename instead of the packaged server", async () => {
    await build(config());
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "unbuilt.mjs", "routes": ["/api"] } } }',
    );
    write(
      "unbuilt.mjs",
      `import * as http from "node:http";
http.createServer((req, res) => res.end("NEW_UNBUILT_SERVER")).listen(process.env.PORT);
`,
    );
    const server = await withoutVitest(() =>
      preview(config({ preview: { port: 0 } })),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];
    const api = await fetch(`${url}api/hello`);
    expect(await api.text()).not.toContain("NEW_UNBUILT_SERVER");
    expect(
      JSON.parse(await (await fetch(`${url}api/hello`)).text()),
    ).toMatchObject({ api: true });
  }, 60_000);

  it("serves a server-emitted asset preview's output directory lacks", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "pages": { "entrypoint": "page-server.mjs", "routes": ["/"] } } }',
    );
    write(
      "page-server.mjs",
      `import * as http from "node:http";
http.createServer((req, res) => res.end("<html>RENDERED</html>")).listen(process.env.PORT);
`,
    );
    const emitter = {
      name: "emit-ssr-asset",
      generateBundle() {
        (this as unknown as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "ssr/server-brand.svg",
          source: "<svg>server only</svg>",
        });
      },
    };
    await build(config({ build: { outDir: "dist/client" } }));
    await build(
      config({
        plugins: [amplify(), emitter],
        build: {
          ssr: path.join(root, "page-server.mjs"),
          outDir: "dist/server",
        },
      }),
    );

    const server = await withoutVitest(() =>
      preview(
        config({
          build: { outDir: "dist/client" },
          preview: { port: 0, headers: { "x-preview-check": "on" } },
        }),
      ),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];
    const asset = await fetch(`${url}ssr/server-brand.svg`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("image/svg");
    expect(await asset.text()).toBe("<svg>server only</svg>");

    // Vite's own static serving answers for it: ranges, ETags and the
    // configured preview headers behave as for client files.
    expect(asset.headers.get("x-preview-check")).toBe("on");
    expect(asset.headers.get("etag")).toBeTruthy();
    const ranged = await fetch(`${url}ssr/server-brand.svg`, {
      headers: { range: "bytes=0-5" },
    });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toHaveLength(6);
  }, 60_000);

  it("serves the current release when the build wrote a custom output directory", async () => {
    write("amplify.jsonc", "{}\n");
    write(
      "index.html",
      '<!doctype html><html><head><script type="module" src="/src/main.js"></script></head><body>REV_ONE</body></html>',
    );
    await build(config());
    // The next release builds into release/ via rollupOptions.output.dir,
    // leaving the first build's dist/ on disk.
    write(
      "index.html",
      '<!doctype html><html><head><script type="module" src="/src/main.js"></script></head><body>REV_TWO</body></html>',
    );
    await build(
      config({
        build: {
          rollupOptions: { output: { dir: path.join(root, "release") } },
        },
      }),
    );

    const server = await withoutVitest(() =>
      preview(config({ preview: { port: 0 } })),
    );
    running.push(server);
    const home = await fetch(server.resolvedUrls!.local[0]);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("REV_TWO");
  }, 60_000);

  it("serves the deployment under a base a late config hook sets", async () => {
    write("amplify.jsonc", "{}\n");
    await build(config({ base: "/shop/" }));
    const lateBase = {
      name: "late-base",
      config: {
        order: "post" as const,
        handler: async () => ({ base: "/shop/" }),
      },
    };
    const server = await withoutVitest(() =>
      preview({
        root,
        logLevel: "error",
        configFile: false,
        plugins: [amplify(), lateBase],
        preview: { port: 0 },
      }),
    );
    running.push(server);
    const home = await fetch(server.resolvedUrls!.local[0]);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("home");
  }, 60_000);

  it("previews the deployment of the root a late hook selects", async () => {
    write("index.html", "<!doctype html><html><body>PARENT</body></html>");
    write("amplify.jsonc", "{}\n");
    await build(config());

    write(
      "apps/shop/index.html",
      "<!doctype html><html><body>SHOP HOME</body></html>",
    );
    write("apps/shop/server.mjs", SERVER_SOURCE);
    write(
      "apps/shop/amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    const shopRoot = path.join(root, "apps", "shop");
    await build({
      root: shopRoot,
      logLevel: "error",
      configFile: false,
      plugins: [amplify()],
    });

    const lateRoot = {
      name: "late-root",
      config: {
        order: "post" as const,
        handler: async () => ({ root: shopRoot }),
      },
    };
    const server = await withoutVitest(() =>
      preview({
        root,
        logLevel: "error",
        configFile: false,
        plugins: [amplify(), lateRoot],
        preview: { port: 0 },
      }),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];
    expect(await (await fetch(url)).text()).toContain("SHOP HOME");
    const api = await fetch(`${url}api/hello`);
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ api: true });
  }, 60_000);
});

describe("a server build with nothing packageable withholds the manifest", () => {
  it("withholds when the declared entrypoint disappeared", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/server/api.mjs", "routes": ["/api"] } } }',
    );
    write("src-server/api.mjs", SERVER_SOURCE);
    const serverBuild = (entryFileNames: string) =>
      config({
        build: {
          ssr: path.join(root, "src-server", "api.mjs"),
          outDir: "dist/server",
          rollupOptions: { output: { entryFileNames } },
        },
      });
    await build(serverBuild("api.mjs"));
    await build(config({ build: { outDir: "dist/client" } }));
    expect(readManifest().compute.api).toBeTruthy();

    // The compiler output moves to web.mjs, so the declared entrypoint is
    // missing.
    await build(serverBuild("web.mjs"));
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
      ),
    ).toBe(true);
  }, 60_000);

  it("withholds when the declaration itself was removed", async () => {
    await build(config());
    expect(readManifest().compute.api).toBeTruthy();
    write("amplify.jsonc", "{}\n");
    await build(
      config({
        build: {
          ssr: path.join(root, "server.mjs"),
          outDir: "dist/server",
        },
      }),
    );
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
  }, 60_000);
});

describe("late root selection in dev", () => {
  it("proxies the declared prefixes even when a post hook moves the root", async () => {
    write(
      "apps/shop/index.html",
      "<!doctype html><html><body>shop</body></html>",
    );
    write("apps/shop/src/main.js", 'console.log("shop");\n');
    write("apps/shop/server.mjs", SERVER_SOURCE);
    write(
      "apps/shop/amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    fs.rmSync(path.join(root, "amplify.jsonc"));
    const lateRoot = {
      name: "late-root",
      config: {
        order: "post" as const,
        handler: async () => ({ root: path.join(root, "apps", "shop") }),
      },
    };
    const server = await withoutVitest(() =>
      createServer({
        root,
        logLevel: "error",
        configFile: false,
        plugins: [lateRoot, amplify()],
        server: { port: 0 },
      }),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    const api = await fetch(`${url}api/hello`);
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ api: true });
  }, 60_000);

  it("routes by the selected root's declaration, not the one seen first", async () => {
    // The initial root declares /root-api, and the selected app declares
    // /shop-api. Only the selected app's prefixes may route to its server.
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/root-api"] } } }',
    );
    write(
      "apps/shop/index.html",
      "<!doctype html><html><body>shop</body></html>",
    );
    write("apps/shop/src/main.js", 'console.log("shop");\n');
    write(
      "apps/shop/server.mjs",
      `import * as http from "node:http";
http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ api: true, url: req.url }));
}).listen(process.env.PORT);
`,
    );
    write(
      "apps/shop/amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/shop-api"] } } }',
    );
    const lateRoot = {
      name: "late-root",
      config: {
        order: "post" as const,
        handler: async () => ({ root: path.join(root, "apps", "shop") }),
      },
    };
    const server = await withoutVitest(() =>
      createServer({
        root,
        logLevel: "error",
        configFile: false,
        plugins: [lateRoot, amplify()],
        server: { port: 0 },
      }),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    const shop = await fetch(`${url}shop-api/hello`);
    expect(shop.status).toBe(200);
    expect(await shop.json()).toMatchObject({ api: true });

    // The abandoned root's prefix is nobody's: Vite's own fallback answers.
    const stale = await fetch(`${url}root-api/hello`);
    expect(stale.headers.get("content-type") ?? "").toContain("text/html");
  }, 60_000);
});

describe("amplify({ ssr }): the fetch-handler entry serves pages", () => {
  const HANDLER = `export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/echo-origin") {
      return new Response(url.origin);
    }
    if (url.pathname === "/env-port") {
      return new Response(String(process.env.PORT ?? ""));
    }
    if (url.pathname === "/go") {
      return Response.redirect(new URL("/products/1", url), 307);
    }
    if (request.method === "POST") {
      const body = await request.text();
      return new Response(JSON.stringify({ echoed: body }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      "<html><body>RENDERED " + url.pathname + "</body></html>",
      {
        status: 200,
        headers: { "content-type": "text/html", "set-cookie": "seen=1" },
      },
    );
  },
};
`;
  const ssrConfig = (entry = "src-server/handler.mjs") =>
    config({
      plugins: [amplify({ ssr: true })],
      build: {
        ssr: entry,
        outDir: "dist/server",
        rollupOptions: { output: { entryFileNames: "handler.mjs" } },
      },
    });
  const clientConfig = () =>
    config({
      plugins: [amplify({ ssr: true })],
      build: { outDir: "dist/client" },
    });

  beforeEach(() => {
    write("amplify.jsonc", "{}\n");
    write("src-server/handler.mjs", HANDLER);
  });

  it("packages the emitted entry behind the root route and answers", async () => {
    await build(clientConfig());
    // The server build has not run: the manifest must be withheld.
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
      ),
    ).toBe(true);

    await build(ssrConfig());
    const manifest = readManifest();
    expect(manifest.compute.ssr).toMatchObject({ directory: "compute/ssr" });
    expect(manifest.routes.at(-1)).toMatchObject({
      source: "^/.*$",
      target: { kind: "compute", computeName: "ssr" },
    });
    expect(
      fs.existsSync(
        path.join(root, "dist", "server", "__amplify-ssr-server.mjs"),
      ),
    ).toBe(true);

    const page = await packagedComputeAnswer("/products/42");
    expect(page.status).toBe(200);
    expect(page.body).toContain("RENDERED /products/42");
    expect(page.headers.get("set-cookie")).toContain("seen=1");

    const posted = await packagedComputeAnswer("/submit", {
      method: "POST",
      body: "payload",
    });
    expect(JSON.parse(posted.body)).toEqual({ echoed: "payload" });

    const redirect = await packagedComputeAnswer("/go");
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get("location")).toContain("/products/1");

    // The hosting edge terminates TLS and forwards the scheme, so URLs the
    // handler builds (redirects included) must carry it. Unknown values
    // never become a scheme.
    const forwarded = await packagedComputeAnswer("/echo-origin", {
      headers: { "x-forwarded-proto": "https" },
    });
    expect(forwarded.body).toMatch(/^https:\/\//);
    const cloudfront = await packagedComputeAnswer("/echo-origin", {
      headers: { "cloudfront-forwarded-proto": "https" },
    });
    expect(cloudfront.body).toMatch(/^https:\/\//);
    const bogus = await packagedComputeAnswer("/echo-origin", {
      headers: { "x-forwarded-proto": "evil" },
    });
    expect(bogus.body).toMatch(/^http:\/\//);
    const secureRedirect = await packagedComputeAnswer("/go", {
      headers: { "x-forwarded-proto": "https" },
    });
    expect(secureRedirect.headers.get("location")).toMatch(/^https:\/\//);
  }, 60_000);

  it("serves project-relative file reads from the packaged compute", async () => {
    // Dev runs the handler from the project directory, so ordinary Node code
    // reads `dist/client/index.html` relative to it (Vite's own SSR guide
    // does this). The packaged launcher moves the process to the packaged
    // app root so the same code works deployed.
    write("content/en.txt", "Customer catalogue greeting\n");
    write(
      "src-server/handler.mjs",
      `import fs from "node:fs/promises";
export default async (request) => {
  const key = new URL(request.url).pathname;
  try {
    if (key === "/template") {
      const html = await fs.readFile("dist/client/index.html", "utf8");
      return new Response(html.includes("home") ? "CATALOGUE TEMPLATE" : "unexpected bytes");
    }
    const text = await fs.readFile("content/en.txt", "utf8");
    return new Response(text.includes("Customer catalogue") ? "ENGLISH LOCALE" : "unexpected bytes");
  } catch (err) {
    return new Response(err.code ?? "ERR", { status: 500 });
  }
};
`,
    );
    await build({
      ...config({
        plugins: [
          amplify({
            ssr: { include: ["dist/client/index.html", "content/en.txt"] },
          }),
        ],
        build: { outDir: "dist/client" },
      }),
    });
    await build({
      ...config({
        plugins: [
          amplify({
            ssr: { include: ["dist/client/index.html", "content/en.txt"] },
          }),
        ],
        build: {
          ssr: "src-server/handler.mjs",
          outDir: "dist/server",
          rollupOptions: { output: { entryFileNames: "handler.mjs" } },
        },
      }),
    });
    const template = await packagedComputeAnswer("/template");
    expect(template.status).toBe(200);
    expect(template.body).toBe("CATALOGUE TEMPLATE");
    const locale = await packagedComputeAnswer("/locale");
    expect(locale.status).toBe(200);
    expect(locale.body).toBe("ENGLISH LOCALE");
  }, 240_000);

  it("serves an html document the handler imports with ?url", async () => {
    // The server collector treats built lowercase .html assets as page
    // templates. An explicit `terms.html?url` import is a resource whose URL
    // the renderer hands out, so it deploys and routes statically.
    write("documents/terms.html", "<main>printable terms</main>");
    write(
      "src-server/handler.mjs",
      `import termsUrl from "../documents/terms.html?url";
export default async () => new Response(termsUrl);
`,
    );
    const ssrConfigWithAssets = () =>
      config({
        plugins: [amplify({ ssr: true })],
        assetsInlineLimit: 0,
        build: {
          ssr: "src-server/handler.mjs",
          outDir: "dist/server",
          ssrEmitAssets: true,
          rollupOptions: {
            output: {
              entryFileNames: "handler.mjs",
              assetFileNames: "documents/[name][extname]",
            },
          },
        },
      });
    await build(ssrConfigWithAssets());
    await build(clientConfig());
    const deployed = path.join(
      root,
      ".amplify",
      "static",
      "documents",
      "terms.html",
    );
    expect(fs.existsSync(deployed)).toBe(true);
    expect(fs.readFileSync(deployed, "utf8")).toBe(
      "<main>printable terms</main>",
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/documents/terms\\.html$",
      ),
    ).toBe(true);
    const page = await packagedComputeAnswer("/whatever");
    expect(page.body).toContain("/documents/terms.html");
  }, 120_000);

  it("keeps a client ?url html asset static ahead of the page server", async () => {
    // With a page server, the route planner treats built lowercase .html
    // files as page templates. A document the client imports with `?url` is
    // a static resource instead, and the renderer must not intercept it. The
    // template, a public html file and the imported resource each keep their
    // own owner.
    write("documents/terms.html", "<main>printable terms</main>");
    write("public/forms/from-public.html", "<title>Public control</title>");
    write(
      "src/main.js",
      `import termsUrl from "../documents/terms.html?url";
console.log(termsUrl);
`,
    );
    write(
      "index.html",
      '<html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
    );
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "documents/[name][extname]" },
          },
        },
      }),
    );
    await build(ssrConfig());
    const manifest = readManifest();
    // The imported document gets an exact static route ahead of the compute
    // catch-all, while built page templates stay with the renderer.
    const terms = manifest.routes.findIndex(
      (route: { source: string }) =>
        route.source === "^/documents/terms\\.html$",
    );
    const catchAll = manifest.routes.findIndex(
      (route: { source: string }) => route.source === "^/.*$",
    );
    expect(terms).toBeGreaterThanOrEqual(0);
    expect(terms).toBeLessThan(catchAll);
    expect(
      manifest.routes.some((route: { source: string }) =>
        route.source.includes("index\\.html"),
      ),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "documents", "terms.html"),
        "utf8",
      ),
    ).toBe("<main>printable terms</main>");
    expect(
      manifest.routes.findIndex(
        (route: { source: string }) =>
          route.source === "^/forms/from-public\\.html$",
      ),
    ).toBeLessThan(catchAll);
  }, 120_000);

  it("packages the dependency branches the compute's Node runtime selects", async () => {
    // Node enables the `node-addons` condition by default, so native Node
    // selects that branch of a dependency that lists it first. The packaged
    // compute must carry the same entry files, or the handler 503s on a
    // module Node resolved at build time.
    write(
      "node_modules/report-dep/package.json",
      JSON.stringify({
        name: "report-dep",
        exports: {
          ".": {
            "node-addons": { import: "./active.mjs", require: "./active.cjs" },
            node: { import: "./fallback.mjs", require: "./fallback.cjs" },
            default: "./fallback.mjs",
          },
        },
      }),
    );
    write(
      "node_modules/report-dep/active.mjs",
      'export const flavor = "active-esm";\n',
    );
    write(
      "node_modules/report-dep/active.cjs",
      'module.exports = { flavor: "active-cjs" };\n',
    );
    write(
      "node_modules/report-dep/fallback.mjs",
      'export const flavor = "fallback-esm";\n',
    );
    write(
      "node_modules/report-dep/fallback.cjs",
      'module.exports = { flavor: "fallback-cjs" };\n',
    );
    write(
      "src-server/handler.mjs",
      `import { flavor } from "report-dep";
export default async () => new Response(flavor);
`,
    );
    await build(ssrConfig());
    await build(clientConfig());
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "ssr",
      "app",
      "node_modules",
      "report-dep",
    );
    expect(fs.existsSync(path.join(dep, "active.mjs"))).toBe(true);
    // `NODE_OPTIONS=--no-addons` selects the fallback branch instead, so the
    // artifact carries the union and either flag setting loads. This test
    // exercises only the import split: no module requires the package.
    expect(fs.existsSync(path.join(dep, "fallback.mjs"))).toBe(true);
    const page = await packagedComputeAnswer("/report");
    expect(page.status).toBe(200);
    expect(page.body).toBe("active-esm");
  }, 240_000);

  it("remembers the renderer's declared conditions for the client-side packaging pass", async () => {
    // A function config can declare `ssr.resolve.externalConditions` only
    // for the SSR invocation. The client build that packages the server
    // afterward must still trace the selected branches.
    write(
      "node_modules/season-dep/package.json",
      JSON.stringify({
        name: "season-dep",
        exports: {
          ".": {
            winter: "./special.mjs",
            node: "./plain.mjs",
            default: "./plain.mjs",
          },
        },
      }),
    );
    write(
      "node_modules/season-dep/special.mjs",
      'export const flavor = "special";\n',
    );
    write(
      "node_modules/season-dep/plain.mjs",
      'export const flavor = "plain";\n',
    );
    write(
      "src-server/handler.mjs",
      `import { flavor } from "season-dep";
export default async () => new Response(flavor);
`,
    );
    await build({
      ...ssrConfig(),
      ssr: { resolve: { externalConditions: ["winter"] } },
    });
    // The client invocation never sees the declaration.
    await build(clientConfig());
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "ssr",
      "app",
      "node_modules",
      "season-dep",
    );
    expect(fs.existsSync(path.join(dep, "special.mjs"))).toBe(true);
    // The union keeps a runtime without the condition loadable too.
    expect(fs.existsSync(path.join(dep, "plain.mjs"))).toBe(true);
  }, 240_000);

  it("expands Vite's mode selector before tracing", async () => {
    // `development|production` in externalConditions resolves to the build's
    // own mode condition when Vite expands external exports.
    write(
      "node_modules/mode-dep/package.json",
      JSON.stringify({
        name: "mode-dep",
        exports: {
          ".": {
            development: "./development.mjs",
            production: "./production.mjs",
            node: "./plain.mjs",
            default: "./plain.mjs",
          },
        },
      }),
    );
    write(
      "node_modules/mode-dep/development.mjs",
      'export const flavor = "development";\n',
    );
    write(
      "node_modules/mode-dep/production.mjs",
      'export const flavor = "production";\n',
    );
    write(
      "node_modules/mode-dep/plain.mjs",
      'export const flavor = "plain";\n',
    );
    write(
      "src-server/handler.mjs",
      `import { flavor } from "mode-dep";
export default async () => new Response(flavor);
`,
    );
    const withSelector = (overrides: InlineConfig): InlineConfig => ({
      ...overrides,
      ssr: { resolve: { externalConditions: ["development|production"] } },
    });
    await build(withSelector(ssrConfig()));
    await build(withSelector(clientConfig()));
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "ssr",
      "app",
      "node_modules",
      "mode-dep",
    );
    // Vite derives the mode condition from NODE_ENV, which the test runner
    // sets. The assertion checks that the selector expands to the build's own
    // mode condition rather than passing through as a literal.
    const expected =
      process.env.NODE_ENV === "production" ? "production" : "development";
    expect(fs.existsSync(path.join(dep, `${expected}.mjs`))).toBe(true);
    // The union keeps the selector-less runtime loadable too.
    expect(fs.existsSync(path.join(dep, "plain.mjs"))).toBe(true);
  }, 240_000);

  it("traces the runtime conditions Vite declares for SSR externals", async () => {
    // `ssr.resolve.externalConditions` declares the conditions the app's
    // server runtime enables, so the packager must select the same
    // conditional branches.
    write(
      "node_modules/season-dep/package.json",
      JSON.stringify({
        name: "season-dep",
        exports: {
          ".": {
            winter: "./special.mjs",
            node: "./plain.mjs",
            default: "./plain.mjs",
          },
        },
      }),
    );
    write(
      "node_modules/season-dep/special.mjs",
      'export const flavor = "special";\n',
    );
    write(
      "node_modules/season-dep/plain.mjs",
      'export const flavor = "plain";\n',
    );
    write(
      "src-server/handler.mjs",
      `import { flavor } from "season-dep";
export default async () => new Response(flavor);
`,
    );
    const withConditions = (overrides: InlineConfig): InlineConfig => ({
      ...overrides,
      ssr: { resolve: { externalConditions: ["winter"] } },
    });
    await build(withConditions(ssrConfig()));
    await build(withConditions(clientConfig()));
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "ssr",
      "app",
      "node_modules",
      "season-dep",
    );
    expect(fs.existsSync(path.join(dep, "special.mjs"))).toBe(true);
  }, 240_000);

  it("reads a named server environment's declared conditions", async () => {
    // A builder app can declare `resolve.externalConditions` on its own named
    // server environment. Packaging reads that environment's resolved value.
    write(
      "node_modules/season-dep/package.json",
      JSON.stringify({
        name: "season-dep",
        exports: {
          ".": {
            winter: "./special.mjs",
            node: "./plain.mjs",
            default: "./plain.mjs",
          },
        },
      }),
    );
    write(
      "node_modules/season-dep/special.mjs",
      'export const flavor = "special";\n',
    );
    write(
      "node_modules/season-dep/plain.mjs",
      'export const flavor = "plain";\n',
    );
    write(
      "server.mjs",
      `import * as http from "node:http";
import { flavor } from "season-dep";
const server = http.createServer((req, res) => res.end(flavor));
server.listen(process.env.PORT, process.env.HOST);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    write("src-server/catalogue.mjs", "export const render = () => 'c';\n");
    const entry = path.join(root, "src-server", "catalogue.mjs");
    const builderConfig = config({
      plugins: [amplify()],
      environments: {
        catalogue: {
          consumer: "server",
          resolve: { externalConditions: ["winter"] },
          build: {
            outDir: "dist/catalogue",
            rollupOptions: {
              input: { catalogue: entry },
              output: { entryFileNames: "[name].mjs" },
            },
          },
        },
      },
    } as InlineConfig);
    const builder = await createBuilder(builderConfig);
    await builder.build(builder.environments.catalogue);
    const clientBuilder = await createBuilder(builderConfig);
    await clientBuilder.build(clientBuilder.environments.client);
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "api",
      "app",
      "node_modules",
      "season-dep",
    );
    expect(fs.existsSync(path.join(dep, "special.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dep, "plain.mjs"))).toBe(true);
  }, 240_000);

  it("keeps a renderer-declared condition when the client pass declares its own", async () => {
    // The SSR invocation declares an extra condition the client invocation
    // does not. The client pass runs last with a nonempty declaration of its
    // own and must union the renderer's remembered condition, not replace it.
    write(
      "node_modules/receipt-dep/package.json",
      JSON.stringify({
        name: "receipt-dep",
        exports: {
          ".": {
            "store-receipts": "./special.mjs",
            node: "./plain.mjs",
            default: "./plain.mjs",
          },
        },
      }),
    );
    write(
      "node_modules/receipt-dep/special.mjs",
      'export const flavor = "special";\n',
    );
    write(
      "node_modules/receipt-dep/plain.mjs",
      'export const flavor = "plain";\n',
    );
    write(
      "src-server/handler.mjs",
      `import { flavor } from "receipt-dep";
export default async () => new Response(flavor);
`,
    );
    await build({
      ...ssrConfig(),
      ssr: {
        resolve: { externalConditions: ["store-common", "store-receipts"] },
      },
    });
    // The client's own, smaller declaration runs last.
    await build({
      ...clientConfig(),
      ssr: { resolve: { externalConditions: ["store-common"] } },
    });
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "ssr",
      "app",
      "node_modules",
      "receipt-dep",
    );
    expect(fs.existsSync(path.join(dep, "special.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dep, "plain.mjs"))).toBe(true);
  }, 240_000);

  it("replaces retired client conditions before packaging", async () => {
    // Both halves build with the `archive-*` conditions, then with the
    // `current-*` ones. The client pass owns its recorded slot: its current
    // resolution replaces the retired one before the condition sets are
    // calculated, so the `archive-prices` branch cannot displace the entry the
    // runtime selects. An empty new declaration clears the slot the same way.
    write(
      "node_modules/price-book/package.json",
      JSON.stringify({
        name: "price-book",
        exports: {
          ".": {
            "archive-prices": "./archive.mjs",
            "current-prices": "./current.mjs",
            node: "./default.mjs",
          },
        },
      }),
    );
    for (const name of ["archive", "current", "default"]) {
      write(
        `node_modules/price-book/${name}.mjs`,
        `export const price = "${name}";\n`,
      );
    }
    write(
      "src-server/handler.mjs",
      `import { price } from "price-book";
export default async () => new Response(price);
`,
    );
    const withConditions = (
      overrides: InlineConfig,
      conditions: string[],
    ): InlineConfig => ({
      ...overrides,
      ssr: { resolve: { externalConditions: conditions } },
    });
    const archive = ["archive-prices", "archive-locale", "archive-layout"];
    const current = ["current-prices", "current-locale", "current-layout"];
    await build(withConditions(ssrConfig(), archive));
    await build(withConditions(clientConfig(), archive));
    // The release moves to the current conditions: SSR rebuild, then client.
    await build(withConditions(ssrConfig(), current));
    await build(withConditions(clientConfig(), current));
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "ssr",
      "app",
      "node_modules",
      "price-book",
    );
    expect(fs.existsSync(path.join(dep, "current.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dep, "default.mjs"))).toBe(true);

    // With an empty client declaration, the client clears its slot instead of
    // leaving the `archive-*` conditions recorded forever.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    await build(withConditions(ssrConfig(), archive));
    await build(withConditions(clientConfig(), archive));
    await build(withConditions(ssrConfig(), current));
    await build(clientConfig());
    expect(fs.existsSync(path.join(dep, "current.mjs"))).toBe(true);
  }, 240_000);

  it("a named environment's declared conditions stay its own", async () => {
    // A named server environment that overrides resolve.externalConditions
    // resolves to exactly that set. Padding it with the top-level declaration
    // would record a condition group no runtime launch matches.
    write("src/main.js", "document.title = 'shop';\n");
    write(
      "src-server/feed.mjs",
      `import http from "node:http";
http.createServer((req, res) => res.end("feed")).listen(
  Number(process.env.PORT),
  process.env.HOST,
);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/feeds/feed.mjs", "routes": ["/api"] } } }',
    );
    const builder = await createBuilder(
      config({
        plugins: [amplify()],
        ssr: { resolve: { externalConditions: ["fr", "retail"] } },
        environments: {
          client: { build: { outDir: "dist/client" } },
          feeds: {
            consumer: "server",
            resolve: { externalConditions: ["summer", "partner"] },
            build: {
              ssr: true,
              outDir: "dist/feeds",
              rollupOptions: {
                input: path.join(root, "src-server", "feed.mjs"),
                output: { entryFileNames: "feed.mjs" },
              },
            },
          },
        },
        builder: { sharedPlugins: true },
      }),
    );
    await builder.build(builder.environments.client);
    await builder.build(builder.environments.feeds);
    const statePath = path.join(root, ".amplify", "server-assets.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const feeds = Object.entries(
      state.producers as Record<string, { conditions?: string[] }>,
    ).find(([key]) => key.startsWith("feeds\u0000"));
    expect(feeds?.[1].conditions).toEqual(["summer", "partner"]);
  }, 240_000);

  it("a client and a renderer keep their branches past the condition-set limit", async () => {
    // The renderer's three conditions and the client's three push the union
    // past the enumeration limit. The trace then covers every combination of
    // the declared sets, so each side's branch still packages and a runtime
    // launched with either side's flags finds its entries.
    write(
      "node_modules/price-book/package.json",
      JSON.stringify({
        name: "price-book",
        exports: {
          ".": {
            "archive-prices": "./archive.mjs",
            "current-prices": "./current.mjs",
            node: "./regular.mjs",
          },
        },
      }),
    );
    for (const name of ["archive", "current", "regular"]) {
      write(
        `node_modules/price-book/${name}.mjs`,
        `export const price = "${name}";\n`,
      );
    }
    write(
      "src-server/handler.mjs",
      `import { price } from "price-book";
export default async () => new Response(price);
`,
    );
    const archive = ["archive-prices", "archive-locale", "archive-layout"];
    const current = ["current-prices", "current-locale", "current-layout"];
    await build({
      ...ssrConfig(),
      ssr: {
        external: ["price-book"],
        resolve: { externalConditions: archive },
      },
    });
    await build({
      ...clientConfig(),
      ssr: {
        external: ["price-book"],
        resolve: { externalConditions: current },
      },
    });
    // A client rebuild reads the renderer's conditions back from the state
    // file and packages the same union.
    await build({
      ...clientConfig(),
      ssr: {
        external: ["price-book"],
        resolve: { externalConditions: current },
      },
    });
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "ssr",
      "app",
      "node_modules",
      "price-book",
    );
    for (const name of ["current", "archive", "regular"]) {
      expect(fs.existsSync(path.join(dep, `${name}.mjs`))).toBe(true);
    }
  }, 240_000);

  it("unions two named server environments' conditions for a shared compute", async () => {
    // `catalogue` and `pricing` each declare their own condition and one
    // declared server imports both outputs. Whichever environment builds
    // last, the packaged compute must trace both selected branches.
    write(
      "node_modules/editions-dep/package.json",
      JSON.stringify({
        name: "editions-dep",
        type: "module",
        exports: {
          "./catalogue": {
            "catalogue-live": "./catalogue-active.mjs",
            node: "./catalogue-standard.mjs",
          },
          "./pricing": {
            "pricing-live": "./pricing-active.mjs",
            node: "./pricing-standard.mjs",
          },
        },
      }),
    );
    for (const name of [
      "catalogue-active",
      "catalogue-standard",
      "pricing-active",
      "pricing-standard",
    ]) {
      write(
        `node_modules/editions-dep/${name}.mjs`,
        `export default "${name}";\n`,
      );
    }
    write(
      "src-server/catalogue.mjs",
      'export const value = async () => (await import("editions-dep/catalogue")).default;\n',
    );
    write(
      "src-server/pricing.mjs",
      'export const value = async () => (await import("editions-dep/pricing")).default;\n',
    );
    write(
      "server.mjs",
      `import * as http from "node:http";
import { value as catalogue } from "./dist/catalogue/page.mjs";
import { value as pricing } from "./dist/pricing/page.mjs";
const server = http.createServer(async (req, res) =>
  res.end(JSON.stringify({ catalogue: await catalogue(), pricing: await pricing() })),
);
server.listen(process.env.PORT, process.env.HOST);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "store": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    const serverEnvironment = (name: string) => ({
      consumer: "server" as const,
      resolve: {
        external: ["editions-dep"],
        externalConditions: [`${name}-live`],
      },
      build: {
        ssr: true,
        outDir: `dist/${name}`,
        rollupOptions: {
          input: path.join(root, "src-server", `${name}.mjs`),
          output: { entryFileNames: "page.mjs" },
        },
      },
    });
    const builderConfig = config({
      plugins: [amplify()],
      environments: {
        catalogue: serverEnvironment("catalogue"),
        pricing: serverEnvironment("pricing"),
      },
    } as InlineConfig);
    const builder = await createBuilder(builderConfig);
    await builder.build(builder.environments.client);
    await builder.build(builder.environments.catalogue);
    await builder.build(builder.environments.pricing);
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "store",
      "app",
      "node_modules",
      "editions-dep",
    );
    // Whichever environment refreshed last, both actives and both standards
    // ship: the runtime may launch with either flag, both, or neither.
    for (const name of [
      "catalogue-active",
      "catalogue-standard",
      "pricing-active",
      "pricing-standard",
    ]) {
      expect(fs.existsSync(path.join(dep, `${name}.mjs`))).toBe(true);
    }
  }, 240_000);

  it("packages every combination of the declared runtime conditions", async () => {
    // `externalConditions: ['wholesale', 'retail', 'node']` promises a
    // runtime launched with any subset of those flags. Each subset can select
    // a different export branch, so the artifact carries them all.
    write(
      "node_modules/tiers-dep/package.json",
      JSON.stringify({
        name: "tiers-dep",
        exports: {
          ".": {
            wholesale: "./wholesale.mjs",
            retail: "./retail.mjs",
            node: "./regular.mjs",
          },
        },
      }),
    );
    for (const name of ["wholesale", "retail", "regular"]) {
      write(
        `node_modules/tiers-dep/${name}.mjs`,
        `export const tier = "${name}";\n`,
      );
    }
    write(
      "src-server/handler.mjs",
      `import { tier } from "tiers-dep";
export default async () => new Response(tier);
`,
    );
    const withConditions = (overrides: InlineConfig): InlineConfig => ({
      ...overrides,
      ssr: {
        resolve: { externalConditions: ["wholesale", "retail", "node"] },
      },
    });
    await build(withConditions(ssrConfig()));
    await build(withConditions(clientConfig()));
    const dep = path.join(
      root,
      ".amplify",
      "compute",
      "ssr",
      "app",
      "node_modules",
      "tiers-dep",
    );
    // `--conditions=retail` alone selects the retail branch, wholesale (alone
    // or with retail) the wholesale one, and no flags the regular one.
    expect(fs.existsSync(path.join(dep, "wholesale.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dep, "retail.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(dep, "regular.mjs"))).toBe(true);
  }, 240_000);

  it("retires a worker's URL references when the worker leaves the build", async () => {
    // Worker evidence persists on the plugin instance across build cycles
    // (watch reuses cached worker bundles), so it is gated on the worker
    // still shipping. A later cycle without the worker, with a plugin
    // emitting a template at the referenced path, hands the URL back to the
    // page server.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "src/worker.js",
      `import help from "../docs-src/help.html?url";
self.onmessage = () => self.postMessage(help);
`,
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const templateWhenAbsent = {
      name: "help-template",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        const present = Object.keys(bundle).some((name) =>
          name.includes("help"),
        );
        if (!present) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "assets/help.html",
            originalFileName: "docs-src/help.html",
            source: "<main>Template shell</main>",
          });
        }
      },
    };
    // One plugin instance across both cycles, like a watch session. The
    // worker emits at a fixed name, so the later template lands on the same
    // key the worker referenced.
    const shared = amplify();
    const cycle = () =>
      build({
        root,
        logLevel: "error",
        configFile: false,
        plugins: [templateWhenAbsent, shared],
        assetsInlineLimit: 0,
        worker: {
          rollupOptions: {
            output: { assetFileNames: "assets/[name][extname]" },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "assets/[name][extname]" },
          },
        },
      });
    const helpRoute = () =>
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("help"),
      );

    await cycle();
    expect(helpRoute()).toBe(true);

    // The worker goes away, and the template takes the referenced path.
    write("src/main.js", 'console.log("no worker");\n');
    fs.rmSync(path.join(root, "src", "worker.js"));
    await cycle();
    expect(helpRoute()).toBe(false);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "assets", "help.html"),
        "utf8",
      ),
    ).toContain("Template shell");
  }, 240_000);

  it("retires a rebuilt worker's dropped reference while the worker stays live", async () => {
    // A worker at a fixed entry name rebuilds with code that drops its
    // reference to the download. The rebuilt inner build must replace the
    // owner's reference set. Accumulated references would keep claiming the
    // path for as long as the worker ships.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "src/worker.js",
      `import help from "../docs-src/help.html?url";
self.onmessage = () => self.postMessage(help);
`,
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const templateWhenAbsent = {
      name: "help-template",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (!bundle["assets/help.html"]) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "assets/help.html",
            originalFileName: "docs-src/help.html",
            source: "<main>Template shell</main>",
          });
        }
      },
    };
    const shared = amplify();
    const cycle = () =>
      build({
        root,
        logLevel: "error",
        configFile: false,
        plugins: [templateWhenAbsent, shared],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "assets/[name][extname]",
              entryFileNames: "jobs/[name].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "assets/[name][extname]" },
          },
        },
      });
    const helpRoute = () =>
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("help"),
      );

    await cycle();
    expect(helpRoute()).toBe(true);

    // The worker stays in use at the same emitted name, and only its
    // reference goes away. The template takes the path.
    write(
      "src/worker.js",
      'self.onmessage = () => self.postMessage("worker ready");\n',
    );
    await cycle();
    expect(helpRoute()).toBe(false);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "assets", "help.html"),
        "utf8",
      ),
    ).toContain("Template shell");
  }, 240_000);

  it("ignores an unrelated link that shares a removed download's basename", async () => {
    // After the download's import is removed, the main entry links a
    // different file that happens to end in the same basename. That substring
    // must not corroborate a lingering reference-map entry. Only the
    // download's own emitted URL counts.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write("public/guides/help.html", "<p>public guide</p>");
    write(
      "src/main.js",
      `import url from "../docs-src/help.html?url";
console.log(url);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const templateWhenAbsent = {
      name: "help-template",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (!bundle["docs/help.html"]) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "docs-src/help.html",
            source: "<main>Template shell</main>",
          });
        }
      },
    };
    const watcher = await build(
      config({
        plugins: [templateWhenAbsent, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute());
      write(
        "src/main.js",
        'document.querySelector("a")?.setAttribute("href", "/guides/help.html");\n',
      );
      await waitFor(() => {
        const deployed = path.join(
          root,
          ".amplify",
          "static",
          "docs",
          "help.html",
        );
        return (
          fs.existsSync(deployed) &&
          fs.readFileSync(deployed, "utf8").includes("Template") &&
          !helpDocRoute()
        );
      });
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a template's own canonical link never claims its path", async () => {
    // The replacement template carries a `<link rel="canonical">` naming its
    // own URL. A file's own text describes the page and is not evidence of a
    // download reference. Otherwise every self-describing template would
    // serve raw.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "src/main.js",
      `import url from "../docs-src/help.html?url";
console.log(url);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const templateWhenAbsent = {
      name: "help-template",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (!bundle["docs/help.html"]) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "docs-src/help.html",
            source:
              '<link rel="canonical" href="/docs/help.html"><main>Template shell</main>',
          });
        }
      },
    };
    const watcher = await build(
      config({
        plugins: [templateWhenAbsent, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute());
      write("src/main.js", 'console.log("render mode");\n');
      await waitFor(() => {
        const deployed = path.join(
          root,
          ".amplify",
          "static",
          "docs",
          "help.html",
        );
        return (
          fs.existsSync(deployed) &&
          fs.readFileSync(deployed, "utf8").includes("Template") &&
          !helpDocRoute()
        );
      });
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a longer URL containing the download's path does not reference it", async () => {
    // `/archive/docs/help.html` and `/docs/help.html.pdf` both contain the
    // removed download's path, but neither references it. Matches are
    // boundary-checked against URL path characters on both sides.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "src/main.js",
      `import url from "../docs-src/help.html?url";
console.log(url);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const templateWhenAbsent = {
      name: "help-template",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (!bundle["docs/help.html"]) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "docs-src/help.html",
            source: "<main>Template shell</main>",
          });
        }
      },
    };
    const watcher = await build(
      config({
        plugins: [templateWhenAbsent, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute());
      write(
        "src/main.js",
        'fetch("/archive/docs/help.html");\nfetch("/docs/help.html.pdf");\n',
      );
      await waitFor(() => {
        const deployed = path.join(
          root,
          ".amplify",
          "static",
          "docs",
          "help.html",
        );
        return (
          fs.existsSync(deployed) &&
          fs.readFileSync(deployed, "utf8").includes("Template") &&
          !helpDocRoute()
        );
      });
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("keeps an inline worker's references across a cached watch rebuild", async () => {
    // A warm rebuild that touches an unrelated module reuses the cached inner
    // worker build without recording its references again, while the inline
    // worker's import module still renders in the consuming chunk. The
    // consumer is the liveness witness, so the download keeps its route.
    write("docs-src/sales.html", "<article>sales handbook</article>");
    write(
      "src/worker.js",
      `import sales from "../docs-src/sales.html?url";
self.onmessage = () => self.postMessage(sales);
`,
    );
    write("src/edition.js", 'export const edition = "cycle-one";\n');
    write(
      "src/main.js",
      `import Job from "./worker.js?worker&inline";
import { edition } from "./edition.js";
new Job();
document.body.dataset.edition = edition;
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const watcher = await build(
      config({
        plugins: [amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const salesRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/sales\\.html$",
      );
    const clientHas = (marker: string) => {
      const dir = path.join(root, ".amplify", "static", "assets");
      if (!fs.existsSync(dir)) return false;
      return fs
        .readdirSync(dir)
        .some(
          (name) =>
            name.endsWith(".js") &&
            fs.readFileSync(path.join(dir, name), "utf8").includes(marker),
        );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => salesRoute() && clientHas("cycle-one"));
      write("src/edition.js", 'export const edition = "cycle-two";\n');
      await waitFor(() => clientHas("cycle-two") && salesRoute());
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "docs", "sales.html"),
          "utf8",
        ),
      ).toBe("<article>sales handbook</article>");
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("keeps both twin workers' downloads at one fixed entry name", async () => {
    // Two inline workers whose inner builds both emit `jobs/job.js` must not
    // overwrite each other's reference records. Records are keyed by the
    // worker's source, not its emitted name.
    write("docs-src/sales.html", "<article>sales handbook</article>");
    write("docs-src/service.html", "<article>service handbook</article>");
    write(
      "src/sales/job.js",
      `import doc from "../../docs-src/sales.html?url";
self.onmessage = () => self.postMessage(doc);
`,
    );
    write(
      "src/service/job.js",
      `import doc from "../../docs-src/service.html?url";
self.onmessage = () => self.postMessage(doc);
`,
    );
    write(
      "src/main.js",
      `import Sales from "./sales/job.js?worker&inline";
import Service from "./service/job.js?worker&inline";
new Sales();
new Service();
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    await build(
      config({
        plugins: [amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/docs/sales\\.html$");
    expect(sources).toContain("^/docs/service\\.html$");
  }, 240_000);

  it("keeps a nested inline worker's download routed", async () => {
    // A worker starts another worker imported as `?worker&inline`. The
    // child's import module renders inside the parent's inner build, not the
    // outer bundle, so a live parent makes its children live.
    write("docs-src/policy.html", "<article>Export policy</article>");
    write(
      "src/leaf.js",
      `import book from "../docs-src/policy.html?url";
self.onmessage = () => self.postMessage(book);
`,
    );
    write(
      "src/outer.js",
      `import Leaf from "./leaf.js?worker&inline";
self.onmessage = () => {
  const child = new Leaf();
  child.onmessage = (e) => self.postMessage(e.data);
  child.postMessage("read");
};
`,
    );
    write(
      "src/main.js",
      'const w = new Worker(new URL("./outer.js", import.meta.url), { type: "module" });\nw.postMessage("read");\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    await build(
      config({
        plugins: [amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/policy\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "docs", "policy.html"),
        "utf8",
      ),
    ).toBe("<article>Export policy</article>");
  }, 240_000);

  it("keeps a nested external worker's download routed", async () => {
    // The child is a `new URL` worker spawned inside another worker. No outer
    // module or outer text names the child. The live parent's own emitted
    // code carries the child's URL.
    write("docs-src/policy.html", "<article>Export policy</article>");
    write(
      "src/leaf.js",
      `import book from "../docs-src/policy.html?url";
self.onmessage = () => self.postMessage(book);
`,
    );
    write(
      "src/outer.js",
      `self.onmessage = () => {
  const child = new Worker(new URL("./leaf.js", import.meta.url), { type: "module" });
  child.onmessage = (e) => self.postMessage(e.data);
  child.postMessage("read");
};
`,
    );
    write(
      "src/main.js",
      'const w = new Worker(new URL("./outer.js", import.meta.url), { type: "module" });\nw.postMessage("read");\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    await build(
      config({
        plugins: [amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
              chunkFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/policy\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("keeps a worker's download when renderBuiltUrl computes the worker URL", async () => {
    // `renderBuiltUrl` receives the worker's filename and returns a runtime
    // expression, so the main chunk never spells the worker's URL. The
    // wrapped callback's per-render record is the liveness witness.
    write("docs-src/policy.html", "<article>Export policy</article>");
    write(
      "src/leaf.js",
      `import book from "../docs-src/policy.html?url";
self.onmessage = () => self.postMessage(book);
`,
    );
    write(
      "src/main.js",
      'const w = new Worker(new URL("./leaf.js", import.meta.url), { type: "module" });\nw.postMessage("read");\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    await build(
      config({
        plugins: [amplify()],
        assetsInlineLimit: 0,
        experimental: {
          renderBuiltUrl(filename: string, { hostType }: { hostType: string }) {
            if (
              hostType === "js" &&
              filename.startsWith("jobs/") &&
              filename.endsWith(".js")
            ) {
              return {
                runtime: `globalThis.jobURL(${JSON.stringify(filename.split("/").pop())})`,
              };
            }
            return undefined;
          },
        },
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      } as InlineConfig),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/policy\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("a twin at a shared entry name never vouches for a tree-shaken worker", async () => {
    // An active external worker and a tree-shaken inline worker both emit
    // `jobs/worker.js`. The emitted file carries the active worker's bytes,
    // so only the active record's references count. The unused worker's
    // template path stays the renderer's, and the active download serves.
    write("docs-src/sales.html", "<article>sales download</article>");
    write("docs-src/service.html", "<article>service download</article>");
    write(
      "src/sales/worker.js",
      `import u from "../../docs-src/sales.html?url";
self.onmessage = () => self.postMessage(u);
`,
    );
    write(
      "src/service/worker.js",
      `import u from "../../docs-src/service.html?url";
self.onmessage = () => self.postMessage(u);
`,
    );
    write(
      "src/library.js",
      `import Sales from "./sales/worker.js?worker&inline";
export const startExport = () => new Sales();
export const label = "service";
`,
    );
    write(
      "src/main.js",
      `import { label } from "./library.js";
document.body.dataset.team = label;
const w = new Worker(new URL("./service/worker.js", import.meta.url), { type: "module" });
w.postMessage("open");
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const template = {
      name: "department-pages",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          delete bundle["docs/sales.html"];
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/sales.html",
            originalFileName: "views/sales.txt",
            source: "<main>Unfilled sales shell</main>",
          });
        },
      },
    };
    await build(
      config({
        plugins: [template, amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).not.toContain("^/docs/sales\\.html$");
    expect(sources).toContain("^/docs/service\\.html$");
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "docs", "sales.html"),
        "utf8",
      ),
    ).toBe("<main>Unfilled sales shell</main>");
  }, 240_000);

  it("a runtime-computed download URL survives a repeated production build", async () => {
    // `renderBuiltUrl` returns a runtime expression, so no output text spells
    // the asset's path. The callback runs again on every render, and its
    // record keeps the route on the second build of the same plugin instance.
    write("forms/handbook.html", "<article>Employee handbook</article>");
    write(
      "src/main.js",
      'window.docURL = new URL("../forms/handbook.html", import.meta.url).pathname;\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const shared = amplify();
    const cycle = () =>
      build({
        root,
        logLevel: "error",
        configFile: false,
        plugins: [shared],
        assetsInlineLimit: 0,
        experimental: {
          renderBuiltUrl(filename: string, { hostType }: { hostType: string }) {
            if (hostType === "js" && filename.endsWith(".html")) {
              return {
                runtime: `globalThis.bookURL(${JSON.stringify(filename)})`,
              };
            }
            return undefined;
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "downloads/[name][extname]" },
          },
        },
      } as InlineConfig);
    const handbookRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/handbook\\.html$",
      );
    await cycle();
    expect(handbookRoute()).toBe(true);
    await cycle();
    expect(handbookRoute()).toBe(true);
  }, 240_000);

  it("a vacated download name never resurrects through a one-cycle gap", async () => {
    // The download exists in cycle one and is gone in cycle two, and a
    // generator's template takes the same name in cycle three. The lingering
    // reference record from cycle one must not pass as fresh after the gap.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phases: Record<string, string> = {
      download:
        'import url from "../docs-src/help.html?url";\ndocument.body.dataset.help = url;\ndocument.body.dataset.edition = "phase-download";\n',
      empty: 'document.body.dataset.edition = "phase-empty";\n',
      template: 'document.body.dataset.edition = "phase-template";\n',
    };
    const templateWhenMarked = {
      name: "help-template",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (
          !fs
            .readFileSync(path.join(root, "src", "main.js"), "utf8")
            .includes("phase-template")
        )
          return;
        delete bundle["docs/help.html"];
        (this as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "docs/help.html",
          originalFileName: "views/help.txt",
          source: "<main>Unfilled shell</main>",
        });
      },
    };
    write("src/main.js", phases.download);
    const watcher = await build(
      config({
        plugins: [templateWhenMarked, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute() && clientHas("phase-download"));
      write("src/main.js", phases.empty);
      await waitFor(() => clientHas("phase-empty") && !helpDocRoute());
      write("src/main.js", phases.template);
      await waitFor(() => {
        const deployed = path.join(
          root,
          ".amplify",
          "static",
          "docs",
          "help.html",
        );
        return (
          clientHas("phase-template") &&
          fs.existsSync(deployed) &&
          fs.readFileSync(deployed, "utf8").includes("Unfilled") &&
          !helpDocRoute()
        );
      });
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a navigation link to the replacement page keeps the renderer's route", async () => {
    // After the download retires, its name hosts a page template and the
    // client links to that page ("/docs/help.html" in the nav). The link is
    // navigation evidence. The file at that name does not descend from the
    // download's source, so the lingering record does not keep the static
    // download route.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const templateWhenMarked = {
      name: "help-template",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (
          !fs
            .readFileSync(path.join(root, "src", "main.js"), "utf8")
            .includes("phase-render")
        )
          return;
        delete bundle["docs/help.html"];
        (this as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "docs/help.html",
          originalFileName: "views/help.txt",
          source: "<main>Unfilled shell</main>",
        });
      },
    };
    write(
      "src/main.js",
      'import url from "../docs-src/help.html?url";\ndocument.body.dataset.download = url;\n',
    );
    const watcher = await build(
      config({
        plugins: [templateWhenMarked, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute());
      write(
        "src/main.js",
        'document.body.dataset.phase = "phase-render";\ndocument.querySelector("a")?.setAttribute("href", "/docs/help.html");\n',
      );
      await waitFor(() => {
        const deployed = path.join(
          root,
          ".amplify",
          "static",
          "docs",
          "help.html",
        );
        return (
          fs.existsSync(deployed) &&
          fs.readFileSync(deployed, "utf8").includes("Unfilled") &&
          !helpDocRoute()
        );
      });
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("retires a tree-shaken worker's reference", async () => {
    // A library exports a worker feature the app never calls. The inner build
    // still runs, and an inline worker even leaves an eager blob stub
    // carrying the asset's URL in the chunk, but its exports are tree-shaken
    // away. The app cannot construct the worker, so its reference claims
    // nothing and a generator's template at that path stays the renderer's.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "src/job.js",
      `import doc from "../docs-src/help.html?url";
self.onmessage = () => self.postMessage(doc);
`,
    );
    write(
      "src/library.js",
      `import Job from "./job.js?worker&inline";
export const exportDocument = () => new Job();
export const label = "Help desk ready";
`,
    );
    write(
      "src/main.js",
      `import { label } from "./library.js";
document.body.dataset.label = label;
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const template = {
      name: "page-templates",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          delete bundle["docs/help.html"];
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "views/help.txt",
            source: "<main>Unfilled shell</main>",
          });
        },
      },
    };
    await build(
      config({
        plugins: [template, amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      ),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "docs", "help.html"),
        "utf8",
      ),
    ).toBe("<main>Unfilled shell</main>");
  }, 240_000);

  it("a download keeps its stable route when its source file switches", async () => {
    // `../en/guide.html?url` becomes `../fr/guide.html?url`, both publishing
    // at /downloads/guide.html. The rendered `?url` module is the per-render
    // consumer witness, whichever source the name serves from.
    write("en/guide.html", "<article>Field guide EN</article>");
    write("fr/guide.html", "<article>Field guide FR</article>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const importFrom = (lang: string) =>
      write(
        "src/main.js",
        `import url from "../${lang}/guide.html?url";\ndocument.body.dataset.download = url;\n`,
      );
    importFrom("en");
    const watcher = await build(
      config({
        plugins: [amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "downloads/[name][extname]" },
          },
        },
      }),
    );
    const guideRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/guide\\.html$",
      );
    const deployedGuide = () => {
      const file = path.join(
        root,
        ".amplify",
        "static",
        "downloads",
        "guide.html",
      );
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => guideRoute() && deployedGuide().includes("EN"));
      importFrom("fr");
      await waitFor(() => deployedGuide().includes("FR") && guideRoute());
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a switched new URL source keeps its stable route", async () => {
    // The same switch through `new URL(..., import.meta.url)`. No module
    // exists, but the pipeline emits the asset exactly while the reference
    // exists, and pipeline emissions carry `names`.
    write("en/guide.html", "<article>Field guide EN</article>");
    write("fr/guide.html", "<article>Field guide FR</article>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const importFrom = (lang: string) =>
      write(
        "src/main.js",
        `window.docURL = new URL("../${lang}/guide.html", import.meta.url).pathname;\n`,
      );
    importFrom("en");
    const watcher = await build(
      config({
        plugins: [amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "downloads/[name][extname]" },
          },
        },
      }),
    );
    const guideRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/guide\\.html$",
      );
    const deployedGuide = () => {
      const file = path.join(
        root,
        ".amplify",
        "static",
        "downloads",
        "guide.html",
      );
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => guideRoute() && deployedGuide().includes("EN"));
      importFrom("fr");
      await waitFor(() => deployedGuide().includes("FR") && guideRoute());
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("retirement survives label-only rebuilds despite a navigation link", async () => {
    // After the template takes a vacated download name, further label-only
    // rebuilds must not re-promote it. The template never gains pipeline
    // provenance, however long the navigation link survives.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        (p === "download"
          ? 'import url from "../docs-src/help.html?url";\ndocument.body.dataset.download = url;\n'
          : 'document.querySelector("a")?.setAttribute("href", "/docs/help.html");\n') +
          `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const templateWhenMarked = {
      name: "help-template",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (
          fs
            .readFileSync(path.join(root, "src", "main.js"), "utf8")
            .includes("phase-download")
        ) {
          return;
        }
        delete bundle["docs/help.html"];
        (this as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "docs/help.html",
          originalFileName: "views/help.txt",
          source: "<main>Unfilled shell</main>",
        });
      },
    };
    phase("download");
    const watcher = await build(
      config({
        plugins: [templateWhenMarked, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute() && clientHas("phase-download"));
      phase("one");
      await waitFor(() => clientHas("phase-one") && !helpDocRoute());
      phase("two");
      await waitFor(() => clientHas("phase-two"));
      expect(helpDocRoute()).toBe(false);
      phase("three");
      await waitFor(() => clientHas("phase-three"));
      expect(helpDocRoute()).toBe(false);
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "docs", "help.html"),
          "utf8",
        ),
      ).toContain("Unfilled");
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("an authored navigation anchor never claims a retired template", async () => {
    // Markup consumes an asset only through subresource references the
    // browser fetches with the page. An authored <a href> navigates, and the
    // renderer may own that page, so the anchor is not evidence of a download
    // reference. That holds even while Vite 8's stale per-chunk record
    // (`viteMetadata.importedAssets`) still lists the name after the
    // download's import is removed.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "index.html",
      '<nav><a href="/docs/help.html">Help centre</a></nav><script type="module" src="/src/main.js"></script>',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        (p === "download"
          ? 'import url from "../docs-src/help.html?url";\ndocument.body.dataset.download = url;\n'
          : "") + `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const template = {
      name: "help-template",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return;
          }
          delete bundle["docs/help.html"];
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "views/help.txt",
            source: "<main>Unfilled shell</main>",
          });
        },
      },
    };
    phase("download");
    const watcher = await build(
      config({
        plugins: [template, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute() && clientHas("phase-download"));
      phase("render");
      await waitFor(() => clientHas("phase-render") && !helpDocRoute());
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "docs", "help.html"),
          "utf8",
        ),
      ).toContain("Unfilled");
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("page metadata never revives a verbatim template copy", async () => {
    // The generator copies its on-disk template byte-for-byte and records
    // real provenance, with a canonical link, a dns-prefetch, a data
    // attribute, an ARIA description and a copied stylesheet string all
    // naming the URL. None of those positions is a browser fetch, so the
    // route stays the renderer's.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write("views/help.html", "UNFILLED HELP TEMPLATE");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        (p === "download"
          ? 'import url from "../docs-src/help.html?url";\ndocument.body.dataset.download = url;\n'
          : "") + `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const template = {
      name: "help-template",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return;
          }
          delete bundle["docs/help.html"];
          const emit = (file: object) =>
            (this as { emitFile(file: object): void }).emitFile(file);
          emit({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "views/help.html",
            source: fs.readFileSync(path.join(root, "views", "help.html")),
          });
          emit({
            type: "asset",
            fileName: "styles/captions.css",
            source: '.help::after{content:"/docs/help.html"}',
          });
        },
      },
      transformIndexHtml: {
        order: "post" as const,
        handler(this: unknown, html: string) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return html;
          }
          return (
            html +
            '<link rel="canonical" href="/docs/help.html">' +
            '<link rel="dns-prefetch" href="/docs/help.html">' +
            '<div data-help-page="/docs/help.html">Help</div>' +
            '<button aria-description="/docs/help.html">Support</button>'
          );
        },
      },
    };
    phase("download");
    const watcher = await build(
      config({
        plugins: [template, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute() && clientHas("phase-download"));
      phase("render");
      await waitFor(() => clientHas("phase-render") && !helpDocRoute());
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "docs", "help.html"),
          "utf8",
        ),
      ).toContain("UNFILLED");
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("inert markup and stylesheet strings never revive a template", async () => {
    // The URL appears in an uninstantiated <template>, a JSON script's
    // markup example, a title attribute's url(), a code sample, a custom
    // element's data attribute, a canonical link shadowed by data-rel, and an
    // external stylesheet's quoted content string and comment. Chromium
    // requests none of them, so the vacated name stays the renderer's.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write("views/help.html", "UNFILLED HELP TEMPLATE");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        (p === "download"
          ? 'import url from "../docs-src/help.html?url";\ndocument.body.dataset.download = url;\n'
          : "") + `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const template = {
      name: "help-template",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return;
          }
          delete bundle["docs/help.html"];
          const emit = (file: object) =>
            (this as { emitFile(file: object): void }).emitFile(file);
          emit({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "views/help.html",
            source: fs.readFileSync(path.join(root, "views", "help.html")),
          });
          emit({
            type: "asset",
            fileName: "styles/sample.css",
            source:
              '@namespace docs url("/docs/help.html");' +
              '.sample::after{content:"url(/docs/help.html)"}' +
              "/* archived background: url(/docs/help.html) */" +
              ':root{--sample:"url(/docs/help.html)"}' +
              '.q{background-image:url("/manifest.json?next=/docs/help.html")}' +
              '.f{background-image:url("/manifest.json#/docs/help.html")}' +
              "@supports (background: url(/docs/help.html)){.s{color:red}}" +
              '@supports (background-image: image-set("/docs/help.html" 1x)){.t{color:red}}',
          });
        },
      },
      transformIndexHtml: {
        order: "post" as const,
        handler(this: unknown, html: string) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return html;
          }
          return (
            html +
            '<link rel="stylesheet" href="/styles/sample.css">' +
            '<template id="dialog"><iframe src="/docs/help.html"></iframe></template>' +
            "<script type='application/json'>{\"body\":\"<img src='/docs/help.html'>\"}</script>" +
            "<pre><code>background: url(/docs/help.html)</code></pre>" +
            '<button title="url(/docs/help.html)">Help</button>' +
            '<support-card data="/docs/help.html">Guide</support-card>' +
            '<link data-rel="preload" rel="canonical" href="/docs/help.html">' +
            '<link rel="preload" as="fetch" href="/manifest.json?next=/docs/help.html">' +
            '<object data="/manifest.json#/docs/help.html"></object>' +
            '<input type="text" src="/docs/help.html" value="Help">' +
            '<input type="hidden" src="/docs/help.html" value="help">' +
            '<input type=" image " src="/docs/help.html" value="view">' +
            "<div><source src='/docs/help.html'></div>" +
            "<section><track src='/docs/help.html'></section>" +
            "<noscript><object data='/docs/help.html'></object></noscript>" +
            '<iframe title="Guide" src="about:blank"><img src="/docs/help.html" alt=""></iframe>' +
            '<xmp>Example: <object data="/docs/help.html"></object></xmp>' +
            '<link rel="stylesheet" disabled href="/docs/help.html">' +
            '<script nomodule src="/docs/help.html"></script>' +
            '<picture><source src="/docs/help.html"><img alt="" src="/cover.png"></picture>' +
            '<audio preload="auto"><source srcset="/docs/help.html 1x"></audio>' +
            '<video><track kind="metadata" src="/docs/help.html"></video>' +
            "<img srcset=\"data:image/svg+xml,/docs/help.html 1x\" alt='cover'>" +
            '<div><template shadowrootmode="open"><span>primary</span></template>' +
            '<template shadowrootmode="open"><object data="/docs/help.html"></object></template></div>' +
            '<div><template shadowrootmode="manual"><object data="/docs/help.html"></object></template></div>' +
            '<a href="/"><template shadowrootmode="open"><object data="/docs/help.html"></object></template></a>' +
            '<template><iframe srcdoc="&lt;object data=&quot;/docs/help.html&quot;&gt;"></iframe></template>' +
            "<style type='text/x-scss'>.button{background:url(/docs/help.html)}</style>" +
            "<script type='application/json'>{\"example\":\"</scripture><img src='/docs/help.html'>\"}</script>" +
            "<textarea>Example: </textareabox><img src='/docs/help.html'></textarea>" +
            '<template><template><iframe src="/docs/help.html"></iframe></template></template>' +
            // srcdoc supplies the document, so the src beside it never
            // fetches, in either attribute order and even when srcdoc is
            // empty. An invalid srcset candidate is dropped, and the modern
            // href outranks xlink:href.
            '<iframe srcdoc="<p>Local guide</p>" src="/docs/help.html"></iframe>' +
            '<iframe src="/docs/help.html" srcdoc="<p>Local guide</p>"></iframe>' +
            '<iframe src="/docs/help.html" srcdoc=""></iframe>' +
            '<img alt="Guide" src="/cover.png" srcset="/docs/help.html 0w">' +
            '<img alt="Guide" src="/cover.png" srcset="/docs/help.html 100w 200w">' +
            '<svg><image xlink:href="/docs/help.html" href="/cover.png"/></svg>'
          );
        },
      },
    };
    phase("download");
    const watcher = await build(
      config({
        plugins: [template, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute() && clientHas("phase-download"));
      phase("render");
      await waitFor(() => clientHas("phase-render") && !helpDocRoute());
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "docs", "help.html"),
          "utf8",
        ),
      ).toContain("UNFILLED");
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a canonical link or copied path never revives a template", async () => {
    // A mention vouches only for a file that is the download it names (the
    // verbatim bytes of a recorded source). A canonical link, a data
    // attribute or a stylesheet string copied into generator output never
    // revives a template at a vacated name.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        (p === "download"
          ? 'import url from "../docs-src/help.html?url";\ndocument.body.dataset.download = url;\n'
          : "") + `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const template = {
      name: "help-template",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return;
          }
          delete bundle["docs/help.html"];
          const emit = (file: object) =>
            (this as { emitFile(file: object): void }).emitFile(file);
          emit({
            type: "asset",
            fileName: "docs/help.html",
            source: "<main>Unfilled shell</main>",
          });
          emit({
            type: "asset",
            fileName: "styles/captions.css",
            source: '.help::after{content:"/docs/help.html"}',
          });
        },
      },
      transformIndexHtml: {
        order: "post" as const,
        handler(this: unknown, html: string) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return html;
          }
          return (
            html +
            '<link rel="canonical" href="/docs/help.html">' +
            '<div data-help-page="/docs/help.html">Help</div>'
          );
        },
      },
    };
    phase("download");
    const watcher = await build(
      config({
        plugins: [template, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute() && clientHas("phase-download"));
      phase("render");
      await waitFor(() => clientHas("phase-render") && !helpDocRoute());
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "docs", "help.html"),
          "utf8",
        ),
      ).toContain("Unfilled");
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a lazy helper's document survives entry minification", async () => {
    // The entry chunk holds only the lazy helper's URL, and the document
    // literal lives in the helper. The entry's fingerprint is its reference
    // to the sibling chunk, which any load-preserving optimizer keeps.
    write("docs-src/policy.html", "<article>Employee benefits</article>");
    write(
      "src/helper.js",
      'import policy from "../docs-src/policy.html?url";\nexport const guide = policy;\n',
    );
    write(
      "src/worker.js",
      'self.onmessage = async () => {\n  const { guide } = await import("./helper.js");\n  self.postMessage(guide);\n};\n',
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const reflow = {
      name: "release-optimizer",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          for (const item of Object.values(bundle)) {
            const asset = item as {
              type?: string;
              fileName?: string;
              source?: unknown;
            };
            if (asset.type !== "asset" || !asset.fileName?.endsWith(".js")) {
              continue;
            }
            const text =
              typeof asset.source === "string"
                ? asset.source
                : Buffer.from(asset.source as Uint8Array).toString("utf8");
            asset.source = text.replace(/\s*\n\s*/g, "").replace("=", " = ");
          }
        },
      },
    };
    await build(
      config({
        plugins: [reflow, amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
              chunkFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/policy\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("a same-named diagnostic carries no worker identity", async () => {
    // A console literal names the document's basename under another
    // directory, and a console-dropping optimizer removes it. The real
    // reference carries the full path, so the worker keeps its document.
    write("docs-src/policy.html", "<article>Employee benefits</article>");
    write(
      "src/worker.js",
      'import policy from "../docs-src/policy.html?url";\nconsole.log("diagnostics/policy.html");\nself.onmessage = () => self.postMessage(policy);\n',
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const dropConsole = {
      name: "release-optimizer",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          for (const item of Object.values(bundle)) {
            const asset = item as {
              type?: string;
              fileName?: string;
              source?: unknown;
            };
            if (asset.type !== "asset" || !asset.fileName?.endsWith(".js")) {
              continue;
            }
            const text =
              typeof asset.source === "string"
                ? asset.source
                : Buffer.from(asset.source as Uint8Array).toString("utf8");
            asset.source = text
              .replace(/console\.log\([^)]*\);?/g, "")
              .replace(/\s*\n\s*/g, "")
              .replace("=", " = ");
          }
        },
      },
    };
    await build(
      config({
        plugins: [dropConsole, amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/policy\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("an ascii-escaped unicode name keeps its worker document routed", async () => {
    // An `ascii_only` optimizer re-spells the literal itself (`\xe9` for
    // é). The survival check accepts the escaped spellings.
    write("docs-src/équipe.html", "<article>Guide équipe</article>");
    write(
      "src/worker.js",
      'import doc from "../docs-src/équipe.html?url";\nself.onmessage = () => self.postMessage(doc);\n',
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const asciiOnly = {
      name: "release-optimizer",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          for (const item of Object.values(bundle)) {
            const asset = item as {
              type?: string;
              fileName?: string;
              source?: unknown;
            };
            if (asset.type !== "asset" || !asset.fileName?.endsWith(".js")) {
              continue;
            }
            const text =
              typeof asset.source === "string"
                ? asset.source
                : Buffer.from(asset.source as Uint8Array).toString("utf8");
            asset.source = text
              .replace(/[^\x00-\x7f]/g, (ch) => {
                const code = ch.codePointAt(0) ?? 0;
                return code <= 0xff
                  ? "\\x" + code.toString(16).padStart(2, "0")
                  : "\\u" + code.toString(16).padStart(4, "0");
              })
              .replace(/\s*\n\s*/g, "")
              .replace("=", " = ");
          }
        },
      },
    };
    await build(
      config({
        plugins: [asciiOnly, amplify()],
        base: "./",
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("quipe"),
      ),
    ).toBe(true);
  }, 240_000);

  it("a worker's sibling-directory document survives minification", async () => {
    // The worker entry, its lazy helper and the document share the media/
    // prefix, so a relative base spells the references as
    // `../chunks/part-….js` and `../docs/handbook.html`. Those are valid URLs
    // that omit the shared directory. Resolution against the referencing
    // chunk's own directory keeps the identity through a byte-rewriting
    // optimizer.
    write("docs-src/handbook.html", "<article>WORKER POLICY</article>");
    write(
      "src/helper.js",
      'import handbook from "../docs-src/handbook.html?url";\nexport const guide = handbook;\n',
    );
    write(
      "src/worker.js",
      'self.onmessage = async () => {\n  const { guide } = await import("./helper.js");\n  self.postMessage(guide);\n};\n',
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const reflow = {
      name: "release-optimizer",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          for (const item of Object.values(bundle)) {
            const asset = item as {
              type?: string;
              fileName?: string;
              source?: unknown;
            };
            if (asset.type !== "asset" || !asset.fileName?.endsWith(".js")) {
              continue;
            }
            const text =
              typeof asset.source === "string"
                ? asset.source
                : Buffer.from(asset.source as Uint8Array).toString("utf8");
            asset.source = text.replace(/\s*\n\s*/g, "").replace("=", " = ");
          }
        },
      },
    };
    await build(
      config({
        plugins: [reflow, amplify()],
        base: "./",
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "media/docs/[name][extname]",
              entryFileNames: "media/workers/guide-[hash].js",
              chunkFileNames: "media/chunks/part-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "media/docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/media/docs/handbook\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("a dropped diagnostic never unroutes a worker's document", async () => {
    // A postprocessor with console-dropping compression removes a
    // diagnostic literal from the worker's code. Only the literals naming the
    // record's own assets carry its identity, so the worker keeps its
    // document routed.
    write("docs-src/policy.html", "<article>Employee benefits</article>");
    write(
      "src/worker.js",
      'import policy from "../docs-src/policy.html?url";\nconsole.log("diagnostics/worker-start.json");\nself.onmessage = () => self.postMessage(policy);\n',
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const dropConsole = {
      name: "release-optimizer",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          for (const item of Object.values(bundle)) {
            const asset = item as {
              type?: string;
              fileName?: string;
              source?: unknown;
            };
            if (asset.type !== "asset" || !asset.fileName?.endsWith(".js")) {
              continue;
            }
            const text =
              typeof asset.source === "string"
                ? asset.source
                : Buffer.from(asset.source as Uint8Array).toString("utf8");
            asset.source = text
              .replace(/console\.log\([^)]*\);?/g, "")
              .replace(/\s*\n\s*/g, "")
              .replace("=", " = ");
          }
        },
      },
    };
    await build(
      config({
        plugins: [dropConsole, amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/policy\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("a file-backed plugin reference publishes its download on every engine", async () => {
    // A plugin transforms a real module into the standard Rollup file
    // reference. The module's id does not show whether a plugin generated
    // the code, but the bundler-minted reference id does.
    write("reports/quarterly.report.mjs", "export default 'quarterly'\n");
    write("reports/quarterly.html", "<article>Quarterly report</article>");
    write(
      "src/main.js",
      'import report from "../reports/quarterly.report.mjs";\nwindow.reportURL = report;\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const publishReports = {
      name: "publish-reports",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/quarterly.report.mjs")) return;
        const ref = (this as { emitFile(file: object): string }).emitFile({
          type: "asset",
          fileName: "reports/quarterly.html",
          originalFileName: "reports/quarterly.html",
          source: fs.readFileSync(
            path.join(root, "reports", "quarterly.html"),
            "utf8",
          ),
        });
        return "export default import.meta.ROLLUP_FILE_URL_" + ref;
      },
    };
    await build(
      config({
        plugins: [publishReports, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client" },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/reports/quarterly\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "reports", "quarterly.html"),
        "utf8",
      ),
    ).toBe("<article>Quarterly report</article>");
  }, 240_000);

  it("a runtime-computed file URL keeps its download live", async () => {
    // A custom resolveFileUrl can return a runtime lookup, joined segments
    // or an encoded spelling, so the rendered text never shows the filename.
    // The reference lives with its export, not with any text.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const a = emit("books/current.html", "CURRENT GUIDE");
        const b = emit("books/archive.html", "ARCHIVE TEMPLATE");
        return (
          "export const current=import.meta.ROLLUP_FILE_URL_" +
          a +
          ";export const previous=import.meta.ROLLUP_FILE_URL_" +
          b
        );
      },
      resolveFileUrl({ fileName }: { fileName: string }) {
        const key = fileName.includes("current") ? "active" : "inactive";
        return "globalThis.lookupGuide(" + JSON.stringify(key) + ")";
      },
    };
    await build(
      config({
        plugins: [guides, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    expect(sources).not.toContain("^/books/archive\\.html$");
  }, 240_000);

  it("an unrelated route string never revives an unused export's file", async () => {
    // A retained navigation statement names the archive URL while the
    // archive's own export is tree-shaken. Pairing by export name, never by
    // text, keeps the archive with the renderer.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const a = emit("books/current.html", "CURRENT GUIDE");
        const b = emit("books/archive.html", "ARCHIVE TEMPLATE");
        return (
          "export const current=import.meta.ROLLUP_FILE_URL_" +
          a +
          ";export const previous=import.meta.ROLLUP_FILE_URL_" +
          b +
          ';globalThis.helpPage="/books/archive.html"'
        );
      },
    };
    await build(
      config({
        plugins: [guides, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    expect(sources).not.toContain("^/books/archive\\.html$");
  }, 240_000);

  it("a postprocessed subresource keeps its static route", async () => {
    // A generateBundle hook edits the emitted handbook's bytes. The object
    // reference in markup and the stylesheet's url() are positions the
    // browser fetches, so the processed file still serves. Byte equality with
    // the source decides nothing either way.
    write("handbook.html", "<!-- edition -->CURRENT GUIDE");
    write("theme.css", ":root { --guide: url('./handbook.html'); }");
    write(
      "index.html",
      '<title>Guides</title><object data="./handbook.html"></object><script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", 'import "../theme.css";\n');
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const finalize = {
      name: "edition-html",
      generateBundle(_options: unknown, bundle: Record<string, unknown>) {
        for (const item of Object.values(bundle)) {
          const asset = item as {
            type?: string;
            fileName?: string;
            source?: unknown;
          };
          if (
            asset.type !== "asset" ||
            !asset.fileName?.startsWith("docs/") ||
            !asset.fileName.endsWith(".html")
          ) {
            continue;
          }
          const content =
            typeof asset.source === "string"
              ? asset.source
              : Buffer.from(asset.source as Uint8Array).toString("utf8");
          asset.source = content.replace("<!-- edition -->", "");
        }
      },
    };
    await build(
      config({
        plugins: [finalize, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/docs/handbook\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "docs", "handbook.html"),
        "utf8",
      ),
    ).toBe("CURRENT GUIDE");
  }, 240_000);

  it("a shared declaration keeps the live download and drops its sibling", async () => {
    // One `export const` carries the discarded reference first and the live
    // one second, and a second statement reuses the live reference after a
    // discarded export already named it. Liveness is per occurrence, judged
    // by what the engine kept, never by the first match in the statement.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const live =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/current.html", "CURRENT GUIDE");
        const dead =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/archive.html", "ARCHIVE TEMPLATE");
        return (
          `export const earlier=${live};` +
          `export const previous=${dead}, current=${live}`
        );
      },
    };
    await build(
      config({
        plugins: [guides, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    expect(sources).not.toContain("^/books/archive\\.html$");
  }, 240_000);

  it("an export list never lends a discarded local's document a route", async () => {
    // The references land in locals first and export through a list
    // (`export { live as current, old as previous }`). The discarded alias's
    // document stays the renderer's. A side-effect use of the notes
    // reference keeps its file even though the discarded `unread` export saw
    // that reference first.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const live =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/current.html", "CURRENT GUIDE");
        const dead =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/archive.html", "ARCHIVE TEMPLATE");
        const aside =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/notes.html", "NOTES PAGE");
        return (
          `const live=${live};const old=${dead};` +
          "export {live as current,old as previous};" +
          `export const unread=${aside};globalThis.notesUrl=${aside}`
        );
      },
    };
    await build(
      config({
        plugins: [guides, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    expect(sources).toContain("^/books/notes\\.html$");
    expect(sources).not.toContain("^/books/archive\\.html$");
  }, 240_000);

  it("a tracked side-effect initializer keeps its download", async () => {
    // The reference sits in an unused local whose initializer has a side
    // effect, so the engine keeps the statement and resolves the URL.
    // Reachability alone cannot show that, but the engine's own
    // `resolveFileUrl` resolutions show it for each render.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const live =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/current.html", "CURRENT GUIDE");
        const tracked =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/audit.html", "AUDIT TRAIL");
        return (
          `export const current=${live};` +
          `const audit=globalThis.audit?.(${tracked});`
        );
      },
    };
    await build(
      config({
        plugins: [guides, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    expect(sources).toContain("^/books/audit\\.html$");
  }, 240_000);

  it("a registration call keeps its download past a first-result resolver", async () => {
    // The app's own resolveFileUrl runs first at order "pre" and returns the
    // URL, and the registration call's result binding is never read. The
    // observer still sees the engine's resolution, so the current guide
    // stays a download and the unused archive stays the renderer's.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const live =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/current.html", "CURRENT GUIDE");
        const dead =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/archive.html", "ARCHIVE TEMPLATE");
        return (
          "const register=(key,url)=>{globalThis.activeGuide=url;return key};" +
          `const registration=register("active",${live});` +
          "export const current=globalThis.activeGuide;" +
          `export const previous=${dead}`
        );
      },
      resolveFileUrl: {
        order: "pre" as const,
        handler({ fileName }: { fileName: string }) {
          return JSON.stringify("/" + fileName);
        },
      },
    };
    await build(
      config({
        plugins: [guides, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    expect(sources).not.toContain("^/books/archive\\.html$");
  }, 240_000);

  it("an engine-resolved reference stays live past a first-result resolver", async () => {
    // The app's resolver answers first, and the archive reference sits in an
    // object property this engine keeps and resolves. The wrapped hook still
    // observes the engine's resolutions, so both files route exactly as the
    // engine's own resolutions say.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const live =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/current.html", "CURRENT GUIDE");
        const dead =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/archive.html", "ARCHIVE TEMPLATE");
        return (
          `const catalog={current:${live},previous:${dead}};` +
          "export const current=catalog.current"
        );
      },
      resolveFileUrl: {
        order: "pre" as const,
        handler({ fileName }: { fileName: string }) {
          return JSON.stringify("/" + fileName);
        },
      },
    };
    await build(
      config({
        plugins: [guides, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    // This engine keeps and resolves the unused property, and the file
    // routes exactly as the engine's resolutions say.
    expect(sources).toContain("^/books/archive\\.html$");
  }, 240_000);

  it("a reused resolver feeds the next build's fresh adapter", async () => {
    // Two builds in one process reuse the app's plugin, and the second build
    // constructs a fresh amplify() instance. The wrapped hook must feed
    // whichever instance is running the current build, so the second build's
    // current guide stays a download and its archive routes as that build's
    // resolutions say.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const live =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/current.html", "CURRENT GUIDE");
        const dead =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/archive.html", "ARCHIVE TEMPLATE");
        return (
          `const catalog={current:${live},previous:${dead}};` +
          "export const current=catalog.current"
        );
      },
      resolveFileUrl: {
        order: "pre" as const,
        handler({ fileName }: { fileName: string }) {
          return JSON.stringify("/" + fileName);
        },
      },
    };
    const run = () =>
      build(
        config({
          plugins: [guides, amplify()],
          assetsInlineLimit: 0,
          build: { outDir: "dist/client", minify: false },
        }),
      );
    await run();
    await run();
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    // This engine keeps and resolves the unused property, and its
    // resolutions say the file serves.
    expect(sources).toContain("^/books/archive\\.html$");
  }, 240_000);

  it("a comma inside a srcset URL keeps its one candidate", async () => {
    // `/docs/handbook,2026.html 1x` is one candidate. Vite emits the file
    // under the comma name, and only the srcset position names it.
    write("handbook.html", "CURRENT GUIDE");
    write(
      "index.html",
      "<title>Guides</title>" +
        '<object data="./handbook.html"></object>' +
        '<script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", "document.body.dataset.ready = 'yes';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const publish = {
      name: "publish-markup",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          const page = bundle["index.html"] as { source?: unknown };
          if (!page) return;
          const text =
            typeof page.source === "string"
              ? page.source
              : Buffer.from(page.source as Uint8Array).toString("utf8");
          page.source = text.replace(
            /<object[^>]*><\/object>/,
            '<img srcset="/docs/handbook,2026.html 1x" alt="guide">',
          );
        },
      },
    };
    await build(
      config({
        plugins: [publish, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: { assetFileNames: () => "docs/handbook,2026[extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some((route: { source: string }) =>
        /handbook.*2026\\.html/.test(route.source),
      ),
    ).toBe(true);
  }, 240_000);

  it("a srcdoc document and an image-set stylesheet keep their files", async () => {
    // The iframe's srcdoc document embeds the vite-emitted handbook, and a
    // stylesheet fetches the manual through a quoted image-set() candidate.
    write("handbook.html", "CURRENT GUIDE");
    write("manual.html", "FIELD MANUAL");
    write(
      "index.html",
      "<title>Guides</title>" +
        '<object id="a" data="./handbook.html"></object>' +
        '<object id="b" data="./manual.html"></object>' +
        '<script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", "document.body.dataset.ready = 'yes';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const publish = {
      name: "publish-markup",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "theme/styles.css",
            source:
              '.cover{background-image:image-set("../docs/manual.html" 1x)}',
          });
          const page = bundle["index.html"] as { source?: unknown };
          if (!page) return;
          const text =
            typeof page.source === "string"
              ? page.source
              : Buffer.from(page.source as Uint8Array).toString("utf8");
          page.source = text
            .replace(
              /<object id="a"[^>]*><\/object>/,
              '<iframe srcdoc="&lt;object data=&quot;/docs/handbook.html&quot;&gt;&lt;/object&gt;"></iframe>',
            )
            .replace(
              /<object id="b"[^>]*><\/object>/,
              '<link rel="stylesheet" href="/theme/styles.css">',
            );
        },
      },
    };
    await build(
      config({
        plugins: [publish, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/docs/handbook\\.html$");
    expect(sources).toContain("^/docs/manual\\.html$");
  }, 240_000);

  it("an entity-spelled localized filename keeps its download", async () => {
    // A CMS spells caf\u00e9.html as caf&eacute;.html, and the browser loads
    // the same vite-emitted file either way.
    write("caf\u00e9.html", "CURRENT GUIDE");
    write(
      "index.html",
      "<title>Guides</title>" +
        '<object data="./caf\u00e9.html"></object>' +
        '<script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", "document.body.dataset.ready = 'yes';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const publish = {
      name: "publish-markup",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          const page = bundle["index.html"] as { source?: unknown };
          if (!page) return;
          const text =
            typeof page.source === "string"
              ? page.source
              : Buffer.from(page.source as Uint8Array).toString("utf8");
          page.source = text.replace(
            /<object[^>]*><\/object>/,
            '<object data="/docs/caf&eacute;.html"></object>',
          );
        },
      },
    };
    await build(
      config({
        plugins: [publish, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: { assetFileNames: () => "docs/caf\u00e9[extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("caf"),
      ),
    ).toBe(true);
  }, 240_000);

  it("a declarative shadow root loads its object", async () => {
    // Chromium attaches `<template shadowrootmode>` content as a shadow root
    // and fetches the object inside it. A plain template nested in another
    // template stays inert.
    write("handbook.html", "CURRENT GUIDE");
    write("archive.html", "OLD ARCHIVE");
    write(
      "index.html",
      "<title>Guides</title>" +
        '<object data="./handbook.html"></object>' +
        '<script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", "document.body.dataset.ready = 'yes';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const publish = {
      name: "publish-markup",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          const page = bundle["index.html"] as { source?: unknown };
          if (!page) return;
          const text =
            typeof page.source === "string"
              ? page.source
              : Buffer.from(page.source as Uint8Array).toString("utf8");
          // The declarative root must sit inside body, under an element that
          // can host a shadow root. Chromium never attaches a declarative
          // shadow root from a template whose parent is head.
          page.source = text.replace(
            /(<object[^>]*><\/object>)/,
            '<body><div id="host"><template shadowrootmode="open">$1</template></div>' +
              '<template><template><iframe src="/docs/archive.html"></iframe></template></template>',
          );
        },
      },
    };
    await build(
      config({
        plugins: [publish, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/docs/handbook\\.html$");
    expect(sources).not.toContain("^/docs/archive\\.html$");
  }, 240_000);

  it("a shared inline config object never merges overlapping builds", async () => {
    // The caller reuses one options object (a root-selecting config hook
    // picks the project) and one preset across overlapping builds. The build
    // identity is the resolved config, never the caller's object.
    const preset = amplify();
    const sites = fs.mkdtempSync(
      path.join(os.tmpdir(), "adapter-vite-inline-"),
    );
    const prepare = (site: string) => {
      const siteRoot = path.join(sites, site);
      fs.mkdirSync(path.join(siteRoot, "public"), { recursive: true });
      fs.writeFileSync(
        path.join(siteRoot, "index.html"),
        "<title>" +
          site +
          '</title><script type="module" src="/main.js"></script>',
      );
      fs.writeFileSync(
        path.join(siteRoot, "main.js"),
        "document.body.dataset.site=" + JSON.stringify(site),
      );
      fs.writeFileSync(path.join(siteRoot, "public", "brand.txt"), site);
      fs.writeFileSync(path.join(siteRoot, "amplify.jsonc"), "{}");
      return siteRoot;
    };
    const packaged = (site: string) => ({
      title: fs
        .readFileSync(
          path.join(sites, site, ".amplify", "static", "index.html"),
          "utf8",
        )
        .match(/<title>([^<]+)/)?.[1],
      brand: fs.readFileSync(
        path.join(sites, site, ".amplify", "static", "brand.txt"),
        "utf8",
      ),
    });
    try {
      prepare("store");
      prepare("office");
      const roots: string[] = [];
      const tenant = {
        name: "tenant-config",
        enforce: "pre" as const,
        config() {
          return { root: path.join(sites, roots.shift()!) };
        },
      };
      let reach!: () => void;
      let release!: () => void;
      const atPackaging = new Promise<void>((resolve) => (reach = resolve));
      const officeDone = new Promise<void>((resolve) => (release = resolve));
      const barrier = {
        name: "publish-catalog",
        generateBundle: {
          order: "pre" as const,
          async handler(this: unknown) {
            const entry = [
              ...(this as { getModuleIds(): Iterable<string> }).getModuleIds(),
            ].find((id) => id.endsWith("/main.js"));
            if (entry && path.basename(path.dirname(entry)) === "store") {
              reach();
              await officeDone;
            }
          },
        },
      };
      // One inline object for every call.
      const inline: InlineConfig = {
        configFile: false,
        logLevel: "error",
        plugins: [tenant, barrier, preset],
        build: { assetsInlineLimit: 0, minify: false },
      };
      const task = (site: string) => {
        roots.push(site);
        return build(inline);
      };
      const store = task("store");
      await Promise.race([
        atPackaging,
        store.then(() => {
          throw new Error("store build never paused at generateBundle");
        }),
      ]);
      try {
        await task("office");
      } finally {
        release();
      }
      await store;
      for (const site of ["store", "office"]) {
        expect(packaged(site)).toEqual({ title: site, brand: site });
      }
      // A plain Promise.all on the same object: each queued root builds
      // exactly once, into its own deployment.
      for (const site of ["store", "office"]) {
        fs.rmSync(path.join(sites, site, ".amplify"), { recursive: true });
      }
      const plain: InlineConfig = {
        configFile: false,
        logLevel: "error",
        plugins: [tenant, preset],
        build: { assetsInlineLimit: 0, minify: false },
      };
      roots.push("store", "office");
      await Promise.all([build(plain), build(plain)]);
      for (const site of ["store", "office"]) {
        expect(packaged(site)).toEqual({ title: site, brand: site });
      }
    } finally {
      fs.rmSync(sites, { recursive: true, force: true });
    }
  }, 240_000);

  it("warns when a preview base has no packaged static tree", async () => {
    // The packaged static tree lives under the base the build used (a
    // limitation the README documents). A preview mounted elsewhere falls
    // back to the configured output directory and must warn about it, never
    // silently validate a draft. A matched base stays silent and serves the
    // release.
    write("amplify.jsonc", "{}\n");
    write(
      "index.html",
      '<!doctype html><html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
    );
    write("public/edition.txt", "release");
    await build(
      config({ base: "/shop/", build: { outDir: "publish/client" } }),
    );
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "shop", "edition.txt"),
        "utf8",
      ),
    ).toBe("release");
    const warnings: string[] = [];
    const logger = {
      hasWarned: false,
      info() {},
      warn(message: string) {
        warnings.push(message);
      },
      warnOnce(message: string) {
        warnings.push(message);
      },
      error() {},
      clearScreen() {},
      hasErrorLogged: () => false,
    };
    const mounted = await withoutVitest(() =>
      preview(
        config({
          base: "/review/",
          customLogger: logger as never,
          preview: { port: 0 },
        }),
      ),
    );
    running.push(mounted);
    expect(
      warnings.some((message) =>
        message.includes("no packaged static files under base"),
      ),
    ).toBe(true);
    // The matched base serves the packaged release silently.
    warnings.length = 0;
    const matched = await withoutVitest(() =>
      preview(
        config({
          base: "/shop/",
          customLogger: logger as never,
          preview: { host: "127.0.0.1", port: 0 },
        }),
      ),
    );
    running.push(matched);
    const port = (matched.httpServer!.address() as { port: number }).port;
    const release = await fetch(`http://127.0.0.1:${port}/shop/edition.txt`);
    expect([release.status, (await release.text()).trim()]).toEqual([
      200,
      "release",
    ]);
    expect(
      warnings.some((message) => message.includes("no packaged static files")),
    ).toBe(false);
  }, 240_000);

  it("overlapping previews serve each deployment's own artifact", async () => {
    // The preview redirect is returned from the config hook, so it belongs
    // to its own resolution. A store preview whose config phase pauses while
    // another server starts on the same preset must still serve the packaged
    // release, not a stale dist file.
    const preset = amplify();
    const sites = fs.mkdtempSync(
      path.join(os.tmpdir(), "adapter-vite-preview-"),
    );
    const prepare = async (site: string) => {
      const siteRoot = path.join(sites, site);
      fs.mkdirSync(path.join(siteRoot, "public"), { recursive: true });
      fs.writeFileSync(path.join(siteRoot, "amplify.jsonc"), "{}");
      const seed = (label: string) => {
        fs.writeFileSync(
          path.join(siteRoot, "public", "price.txt"),
          site + " " + label,
        );
        fs.writeFileSync(
          path.join(siteRoot, "index.html"),
          "<title>" + site + " " + label + "</title><p>Edition</p>",
        );
      };
      // A stale plain-vite dist, then the packaged release.
      seed("draft");
      await build({
        root: siteRoot,
        configFile: false,
        logLevel: "error",
        build: { outDir: "dist" },
      });
      seed("release");
      await build({
        root: siteRoot,
        configFile: false,
        logLevel: "error",
        plugins: [amplify()],
        build: { outDir: "publish/client" },
      });
      return siteRoot;
    };
    const price = async (server: PreviewServer | ViteDevServer) => {
      const port = (server.httpServer!.address() as { port: number }).port;
      const response = await fetch(`http://127.0.0.1:${port}/price.txt`, {
        signal: AbortSignal.timeout(5_000),
      });
      return [response.status, (await response.text()).trim()];
    };
    const previewConfig = (
      site: string,
      extra: unknown[] = [],
    ): InlineConfig => ({
      root: path.join(sites, site),
      configFile: false,
      logLevel: "error",
      plugins: [...extra, preset] as InlineConfig["plugins"],
      preview: { host: "127.0.0.1", port: 0 },
      server: { host: "127.0.0.1", port: 0 },
    });
    try {
      await prepare("store");
      await prepare("office");
      // Phase 1: the store preview pauses in its config phase while the
      // office preview starts to completion on the same preset.
      let arrive!: () => void;
      let unlock!: () => void;
      const entered = new Promise<void>((resolve) => (arrive = resolve));
      const released = new Promise<void>((resolve) => (unlock = resolve));
      const pauseConfig = {
        name: "catalog-content",
        enforce: "post" as const,
        config: {
          order: "post" as const,
          async handler() {
            arrive();
            await released;
          },
        },
      };
      const pending = withoutVitest(() =>
        preview(previewConfig("store", [pauseConfig])),
      );
      await Promise.race([
        entered,
        pending.then(() => {
          throw new Error("store preview never paused in its config phase");
        }),
      ]);
      let office: PreviewServer;
      try {
        office = await withoutVitest(() => preview(previewConfig("office")));
      } finally {
        unlock();
      }
      running.push(office);
      const store = await pending;
      running.push(store);
      expect(await price(store)).toEqual([200, "store release"]);
      expect(await price(office)).toEqual([200, "office release"]);
      // Phase 2: a dev server starting on the same preset while a preview
      // pauses must not steal or grant the redirect.
      let arrive2!: () => void;
      let unlock2!: () => void;
      const entered2 = new Promise<void>((resolve) => (arrive2 = resolve));
      const released2 = new Promise<void>((resolve) => (unlock2 = resolve));
      const pause2 = {
        name: "catalog-content-2",
        enforce: "post" as const,
        config: {
          order: "post" as const,
          async handler(_config: unknown, env: { command: string }) {
            if (env.command === "serve") {
              arrive2();
              await released2;
            }
          },
        },
      };
      const pending2 = withoutVitest(() =>
        preview(previewConfig("store", [pause2])),
      );
      await Promise.race([
        entered2,
        pending2.then(() => {
          throw new Error("second store preview never paused");
        }),
      ]);
      let dev: ViteDevServer;
      try {
        dev = await withoutVitest(async () => {
          const server = await createServer(previewConfig("office"));
          await server.listen();
          return server;
        });
      } finally {
        unlock2();
      }
      running.push(dev);
      const store2 = await pending2;
      running.push(store2);
      expect(await price(store2)).toEqual([200, "store release"]);
      // The dev server serves its own public file, never the deployment's.
      expect(await price(dev)).toEqual([200, "office release"]);
    } finally {
      fs.rmSync(sites, { recursive: true, force: true });
    }
  }, 240_000);

  it("two dev servers on one preset keep their own declared APIs", async () => {
    // Sessions, ports and teardown belong to the server, not the preset:
    // both APIs answer while both servers run, a restart of one never stops
    // the other, and a closed middleware-mode server leaves no sticky flag
    // behind.
    const preset = amplify();
    const sites = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-dev-"));
    const prepare = (site: string) => {
      const siteRoot = path.join(sites, site);
      fs.mkdirSync(siteRoot, { recursive: true });
      fs.writeFileSync(
        path.join(siteRoot, "package.json"),
        '{"type":"module","private":true}',
      );
      fs.writeFileSync(
        path.join(siteRoot, "amplify.jsonc"),
        '{ "servers": { "api": { "entrypoint": "api.mjs", "routes": ["/api"] } } }',
      );
      fs.writeFileSync(
        path.join(siteRoot, "index.html"),
        "<title>" + site + "</title>",
      );
      fs.writeFileSync(
        path.join(siteRoot, "api.mjs"),
        "import http from 'node:http';" +
          "http.createServer((req,res)=>res.end(" +
          JSON.stringify("API " + site) +
          ")).listen(Number(process.env.PORT),'127.0.0.1');",
      );
      return siteRoot;
    };
    const devConfig = (
      site: string,
      plugin: unknown,
      middleware = false,
    ): InlineConfig => ({
      configFile: false,
      root: path.join(sites, site),
      logLevel: "error",
      plugins: [plugin] as InlineConfig["plugins"],
      server: { host: "127.0.0.1", port: 0, middlewareMode: middleware },
    });
    const api = async (server: ViteDevServer, site: string, stage: string) => {
      const port = (server.httpServer!.address() as { port: number }).port;
      const answered = await pollFor(async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/api/edition`, {
            signal: AbortSignal.timeout(2_000),
          });
          return (
            response.status === 200 &&
            (await response.text()).trim() === "API " + site
          );
        } catch {
          return false;
        }
      }, 30_000);
      expect(answered, `${site} API unreachable at ${stage}`).toBe(true);
    };
    try {
      prepare("store");
      prepare("office");
      const store = await withoutVitest(() =>
        createServer(devConfig("store", preset)),
      );
      running.push(store);
      await store.listen();
      await api(store, "store", "alone");
      const office = await withoutVitest(() =>
        createServer(devConfig("office", preset)),
      );
      running.push(office);
      await office.listen();
      await api(office, "office", "second-open");
      await api(store, "store", "both-open");
      await withoutVitest(() => store.restart());
      await api(store, "store", "after-restart");
      await api(office, "office", "sibling-restarted");
      // Middleware mode comes and goes without leaving its flag behind.
      const embedded = amplify();
      const tool = await withoutVitest(() =>
        createServer(devConfig("store", embedded, true)),
      );
      await tool.close();
      const standalone = await withoutVitest(() =>
        createServer(devConfig("office", embedded)),
      );
      running.push(standalone);
      await standalone.listen();
      await api(standalone, "office", "standalone-after-middleware");
    } finally {
      fs.rmSync(sites, { recursive: true, force: true });
    }
  }, 240_000);

  it("a shared preset serves each overlapping project its own output", async () => {
    // One amplify() result reused across projects in the same process must
    // package every project from its own root, config and evidence, whether
    // the builds overlap under coordination, run in a plain Promise.all or
    // run one after another.
    const preset = amplify();
    const sites = fs.mkdtempSync(
      path.join(os.tmpdir(), "adapter-vite-preset-"),
    );
    const prepare = (site: string) => {
      const siteRoot = path.join(sites, site);
      fs.mkdirSync(path.join(siteRoot, "public"), { recursive: true });
      fs.writeFileSync(
        path.join(siteRoot, "index.html"),
        "<title>" +
          site +
          '</title><script type="module" src="/entry.js"></script><main>' +
          site +
          "</main>",
      );
      fs.writeFileSync(
        path.join(siteRoot, "entry.js"),
        "document.body.dataset.site=" + JSON.stringify(site),
      );
      fs.writeFileSync(path.join(siteRoot, "public", "brand.txt"), site);
      fs.writeFileSync(path.join(siteRoot, "amplify.jsonc"), "{}");
      return siteRoot;
    };
    const siteConfig = (site: string, extra: unknown[] = []): InlineConfig => ({
      configFile: false,
      root: path.join(sites, site),
      logLevel: "error",
      plugins: [...extra, preset],
      build: { assetsInlineLimit: 0, minify: false },
    });
    const packaged = (site: string) => ({
      title: fs
        .readFileSync(
          path.join(sites, site, ".amplify", "static", "index.html"),
          "utf8",
        )
        .match(/<title>([^<]+)/)?.[1],
      brand: fs.readFileSync(
        path.join(sites, site, ".amplify", "static", "brand.txt"),
        "utf8",
      ),
    });
    const expectOwnOutputs = () => {
      for (const site of ["store", "office"]) {
        expect(packaged(site)).toEqual({ title: site, brand: site });
      }
    };
    try {
      prepare("store");
      prepare("office");
      // Coordinated overlap: the store pauses at generateBundle while the
      // office build runs to completion on the same preset.
      let reach!: () => void;
      let release!: () => void;
      const atPackaging = new Promise<void>((resolve) => (reach = resolve));
      const officeDone = new Promise<void>((resolve) => (release = resolve));
      const cooperate = {
        name: "cooperate",
        generateBundle: {
          order: "pre" as const,
          async handler() {
            reach();
            await officeDone;
          },
        },
      };
      const store = build(siteConfig("store", [cooperate]));
      await Promise.race([
        atPackaging,
        store.then(() => {
          throw new Error("store build never paused at generateBundle");
        }),
      ]);
      try {
        await build(siteConfig("office"));
      } finally {
        release();
      }
      await store;
      expectOwnOutputs();
      // Plain Promise.all on the same preset.
      fs.rmSync(path.join(sites, "store", ".amplify"), { recursive: true });
      fs.rmSync(path.join(sites, "office", ".amplify"), { recursive: true });
      await Promise.all([
        build(siteConfig("store")),
        build(siteConfig("office")),
      ]);
      expectOwnOutputs();
      // Sequential reuse stays correct too.
      fs.rmSync(path.join(sites, "store", ".amplify"), { recursive: true });
      await build(siteConfig("store"));
      expectOwnOutputs();
    } finally {
      fs.rmSync(sites, { recursive: true, force: true });
    }
  }, 240_000);

  it("overlapping independent builds keep their own file ownership", async () => {
    // Two storefronts build in one process and both emit books/archive.html.
    // Resolutions must reach only the instance of the build they happened
    // in: the main build's unused archive stays the renderer's while the
    // sibling's live archive is the sibling's download.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const live =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/current.html", "CURRENT GUIDE");
        const dead =
          "import.meta.ROLLUP_FILE_URL_" +
          emit("books/archive.html", "ARCHIVE TEMPLATE");
        return (
          `const previous=${dead};function pick(unused){return unused}` +
          `export const current=pick(${live});export {previous}`
        );
      },
      resolveFileUrl({ fileName }: { fileName: string }) {
        return JSON.stringify("/" + fileName);
      },
    };
    let reach!: () => void;
    let release!: () => void;
    const atPackaging = new Promise<void>((resolve) => (reach = resolve));
    const siblingFinished = new Promise<void>((resolve) => (release = resolve));
    const cooperate = {
      name: "cooperate",
      generateBundle: {
        order: "pre" as const,
        async handler() {
          reach();
          await siblingFinished;
        },
      },
    };
    const sibling = fs.mkdtempSync(
      path.join(os.tmpdir(), "adapter-vite-sibling-"),
    );
    try {
      fs.writeFileSync(
        path.join(sibling, "package.json"),
        '{"type":"module","private":true}',
      );
      fs.writeFileSync(
        path.join(sibling, "index.html"),
        '<title>Other site</title><script type="module" src="/main.mjs"></script>',
      );
      fs.writeFileSync(path.join(sibling, "main.mjs"), "window.pick=null");
      fs.writeFileSync(path.join(sibling, "amplify.jsonc"), "{}");
      const publisher = {
        name: "company-catalog",
        transform(this: unknown, _code: string, id: string) {
          if (!id.endsWith("/main.mjs")) return;
          const ref = (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName: "books/archive.html",
            source: "SIBLING CATALOG",
          });
          return "window.pick=import.meta.ROLLUP_FILE_URL_" + ref;
        },
        resolveFileUrl({ fileName }: { fileName: string }) {
          return JSON.stringify("/" + fileName);
        },
      };
      const main = build(
        config({
          plugins: [cooperate, guides, amplify()],
          assetsInlineLimit: 0,
          build: { outDir: "dist/client", minify: false },
        }),
      );
      await Promise.race([
        atPackaging,
        main.then(() => {
          throw new Error("main build never paused at generateBundle");
        }),
      ]);
      try {
        await build({
          root: sibling,
          logLevel: "error",
          configFile: false,
          plugins: [publisher, amplify()],
          build: { minify: false },
        });
      } finally {
        release();
      }
      await main;
      expect(
        fs.readFileSync(
          path.join(sibling, "dist", "books", "archive.html"),
          "utf8",
        ),
      ).toBe("SIBLING CATALOG");
      const mainSources = readManifest().routes.map(
        (route: { source: string }) => route.source,
      );
      expect(mainSources).toContain("^/books/current\\.html$");
      expect(mainSources).not.toContain("^/books/archive\\.html$");
      const siblingSources = JSON.parse(
        fs.readFileSync(
          path.join(sibling, ".amplify", "deployment-manifest.json"),
          "utf8",
        ),
      ).routes.map((route: { source: string }) => route.source);
      expect(siblingSources).toContain("^/books/archive\\.html$");
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  }, 240_000);

  it("finished builds release their configurations", async () => {
    // The observation registry must not root a completed build. A child
    // process builds four independent sites with fresh amplify() instances,
    // drops its references and forces GC. Every resolved config must be
    // collectable.
    const { fileURLToPath, pathToFileURL } = await import("node:url");
    const { createRequire } = await import("node:module");
    const { spawnSync } = await import("node:child_process");
    const here = fileURLToPath(import.meta.url);
    const adapterEntry = path.resolve(here, "..", "..", "dist", "plugin.js");
    expect(fs.existsSync(adapterEntry)).toBe(true);
    const viteEntry = createRequire(import.meta.url).resolve("vite");
    write(
      "probe.mjs",
      [
        "import fs from 'node:fs/promises'",
        "import path from 'node:path'",
        `const {build} = await import(${JSON.stringify(pathToFileURL(viteEntry).href)})`,
        `const {amplify} = await import(${JSON.stringify(pathToFileURL(adapterEntry).href)})`,
        "const refs=[]",
        "for (const index of [1,2,3,4]) {",
        "  const root=path.resolve('site-'+index)",
        "  await fs.mkdir(root,{recursive:true})",
        "  await fs.writeFile(path.join(root,'index.html'),'<main>Catalog '+index+'</main>')",
        "  await fs.writeFile(path.join(root,'amplify.jsonc'),'{}')",
        "  const inspect={name:'inspect',configResolved(config){refs.push(new WeakRef(config))}}",
        "  await build({root,configFile:false,logLevel:'silent',plugins:[inspect,amplify()]})",
        "}",
        "for(let i=0;i<10;i++){await new Promise(r=>setImmediate(r));globalThis.gc();await new Promise(r=>setTimeout(r,15))}",
        "console.log(JSON.stringify({builds:refs.length,reachable:refs.map(ref=>Boolean(ref.deref()))}))",
      ].join("\n"),
    );
    const result = spawnSync(process.execPath, ["--expose-gc", "probe.mjs"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const record = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    expect(record.builds).toBe(4);
    expect(record.reachable).toEqual([false, false, false, false]);
  }, 240_000);

  it("a srcdoc's own base and a shadow base stay in their documents", async () => {
    // The srcdoc document's `<base href>` rebases the object in that
    // document, and a base inside a shadow root rebases nothing outside it.
    write("handbook.html", "CURRENT GUIDE");
    write("manual.html", "FIELD MANUAL");
    write(
      "index.html",
      "<title>Guides</title>" +
        '<object id="a" data="./handbook.html"></object>' +
        '<object id="b" data="./manual.html"></object>' +
        '<script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", "document.body.dataset.ready = 'yes';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const publish = {
      name: "publish-markup",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          const page = bundle["index.html"] as { source?: unknown };
          if (!page) return;
          const text =
            typeof page.source === "string"
              ? page.source
              : Buffer.from(page.source as Uint8Array).toString("utf8");
          page.source = text
            .replace(
              /<object id="a"[^>]*><\/object>/,
              '<iframe srcdoc="&lt;base href=&quot;/docs/&quot;&gt;&lt;object data=&quot;handbook.html&quot;&gt;&lt;/object&gt;"></iframe>',
            )
            .replace(
              /<object id="b"[^>]*><\/object>/,
              '<body><span><template shadowrootmode="open"><base href="/preview/"></template></span>' +
                '<object data="docs/manual.html"></object></body>',
            );
        },
      },
    };
    await build(
      config({
        plugins: [publish, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/docs/handbook\\.html$");
    expect(sources).toContain("^/docs/manual\\.html$");
    expect(sources.join()).not.toContain("preview");
  }, 240_000);

  it("an SVG filter image and the modern href keep the real files", async () => {
    // parse5 preserves feImage's case in foreign content, and Chromium
    // prefers `href` over `xlink:href` in either attribute order, so it never
    // fetches the retired page that `xlink:href` names.
    write("handbook.html", "CURRENT GUIDE");
    write("manual.html", "FIELD MANUAL");
    write("retired.html", "RETIRED TEMPLATE");
    write(
      "index.html",
      "<title>Guides</title>" +
        '<object id="a" data="./handbook.html"></object>' +
        '<object id="b" data="./manual.html"></object>' +
        '<object id="c" data="./retired.html"></object>' +
        '<script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", "document.body.dataset.ready = 'yes';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const publish = {
      name: "publish-markup",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          const page = bundle["index.html"] as { source?: unknown };
          if (!page) return;
          const text =
            typeof page.source === "string"
              ? page.source
              : Buffer.from(page.source as Uint8Array).toString("utf8");
          page.source = text
            .replace(
              /<object id="a"[^>]*><\/object>/,
              '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">' +
                '<defs><filter id="stamp"><feImage href="/docs/handbook.html"></feImage></filter></defs>' +
                '<rect width="28" height="28" filter="url(#stamp)"/></svg>',
            )
            .replace(
              /<object id="b"[^>]*><\/object>/,
              '<svg><image xlink:href="/docs/retired.html" href="/docs/manual.html"/></svg>',
            )
            .replace(/<object id="c"[^>]*><\/object>/, "");
        },
      },
    };
    await build(
      config({
        plugins: [publish, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/docs/handbook\\.html$");
    expect(sources).toContain("^/docs/manual\\.html$");
    expect(sources).not.toContain("^/docs/retired\\.html$");
  }, 240_000);

  it("disabled preloads, nomodule module scripts and application/x-javascript scripts still fetch", async () => {
    // `disabled` turns off only stylesheets and `nomodule` only classic
    // scripts. application/x-javascript is an executable script type. A
    // nonbreaking space stays inside a srcset URL.
    write("alpha.html", "CURRENT GUIDE A");
    write("beta.html", "CURRENT GUIDE B");
    write("gamma.html", "CURRENT GUIDE C");
    write("delta.html", "CURRENT GUIDE D");
    write(
      "index.html",
      "<title>Guides</title>" +
        '<object id="a" data="./alpha.html"></object>' +
        '<object id="b" data="./beta.html"></object>' +
        '<object id="c" data="./gamma.html"></object>' +
        '<object id="d" data="./delta.html"></object>' +
        '<script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", "document.body.dataset.ready = 'yes';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const names: Record<string, string> = {
      alpha: "docs/alpha.html",
      beta: "docs/beta.html",
      gamma: "docs/gamma.html",
      delta: "docs/delta\u00a0guide.html",
    };
    const publish = {
      name: "publish-markup",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          const page = bundle["index.html"] as { source?: unknown };
          if (!page) return;
          const text =
            typeof page.source === "string"
              ? page.source
              : Buffer.from(page.source as Uint8Array).toString("utf8");
          page.source = text
            .replace(
              /<object id="a"[^>]*><\/object>/,
              '<link rel="preload" as="fetch" crossorigin disabled href="/docs/alpha.html">',
            )
            .replace(
              /<object id="b"[^>]*><\/object>/,
              '<script type="module" nomodule src="/docs/beta.html"></script>',
            )
            .replace(
              /<object id="c"[^>]*><\/object>/,
              '<script type="application/x-javascript" src="/docs/gamma.html"></script>',
            )
            .replace(
              /<object id="d"[^>]*><\/object>/,
              '<img srcset="/docs/delta&#160;guide.html 1x" alt="guide">',
            );
        },
      },
    };
    await build(
      config({
        plugins: [publish, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: {
              assetFileNames: (info: { names?: string[]; name?: string }) => {
                const original = info.names?.[0] ?? info.name ?? "";
                const key = original.replace(/\.html$/, "");
                return names[key] ?? "docs/[name][extname]";
              },
            },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/docs/alpha\\.html$");
    expect(sources).toContain("^/docs/beta\\.html$");
    expect(sources).toContain("^/docs/gamma\\.html$");
    expect(
      sources.some((source: string) => /delta.*guide\\.html/.test(source)),
    ).toBe(true);
  }, 240_000);

  it("decoded and rebased spellings keep downloads live across a watch rebuild", async () => {
    // After the imports are dropped, a generator re-emits the three
    // documents and the page references each through exactly one spelling
    // the browser decodes or resolves: an `&amp;` character reference, a
    // <base>-resolved relative URL, and a CSS-escaped `u\72 l()` token. Each
    // route survives only through its own decoded, resolved position.
    write("docs-src/terms&conditions.html", "TERMS SHEET");
    write("docs-src/handbook.html", "CURRENT GUIDE");
    write("docs-src/manual.html", "FIELD MANUAL");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        (p === "download"
          ? 'import terms from "../docs-src/terms&conditions.html?url";\n' +
            'import handbook from "../docs-src/handbook.html?url";\n' +
            'import manual from "../docs-src/manual.html?url";\n' +
            "document.body.dataset.downloads = [terms, handbook, manual].join();\n"
          : "") + `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const slash = String.fromCharCode(92);
    const template = {
      name: "publish-markup",
      generateBundle: {
        order: "post" as const,
        handler(this: unknown) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return;
          }
          const emit = (file: object) =>
            (this as { emitFile(file: object): void }).emitFile(file);
          for (const name of [
            "terms&conditions.html",
            "handbook.html",
            "manual.html",
          ]) {
            emit({
              type: "asset",
              fileName: "docs/" + name,
              originalFileName: "docs-src/" + name,
              source: fs.readFileSync(path.join(root, "docs-src", name)),
            });
          }
          emit({
            type: "asset",
            fileName: "styles/site.css",
            source:
              ".m{background:u" +
              slash +
              "72 l('/docs/manu" +
              slash +
              "61 l.html')}",
          });
        },
      },
      transformIndexHtml: {
        order: "post" as const,
        handler(html: string) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return html;
          }
          return (
            '<base href="/docs/">' +
            html +
            '<object data="/docs/terms&amp;conditions.html"></object>' +
            '<object data="handbook.html"></object>' +
            '<link rel="stylesheet" href="/styles/site.css">'
          );
        },
      },
    };
    phase("download");
    const watcher = await build(
      config({
        plugins: [template, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              // A literal template: `[name]` sanitizes the ampersand.
              assetFileNames: (info: { names?: string[]; name?: string }) =>
                (info.names ?? [info.name ?? ""]).some((name) =>
                  (name ?? "").includes("terms"),
                )
                  ? "docs/terms&conditions[extname]"
                  : "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const routeSet = () => {
      const sources = readManifest().routes.map(
        (route: { source: string }) => route.source,
      );
      return {
        terms: sources.some((route: string) => route.includes("terms")),
        handbook: sources.includes("^/docs/handbook\\.html$"),
        manual: sources.includes("^/docs/manual\\.html$"),
      };
    };
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => {
        const routes = routeSet();
        return (
          clientHas("phase-download") &&
          routes.terms &&
          routes.handbook &&
          routes.manual
        );
      });
      phase("final");
      await waitFor(() => clientHas("phase-final"));
      const routes = routeSet();
      expect(routes.terms).toBe(true);
      expect(routes.handbook).toBe(true);
      expect(routes.manual).toBe(true);
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a quoted delimiter never hides a real subresource", async () => {
    // An attribute value may hold a literal `>` before the fetching
    // attribute, and `data-rel` is a different attribute than `rel`. The
    // browser fetches both files, so both keep their static routes.
    write("handbook.html", "CURRENT GUIDE");
    write("manual.html", "FIELD MANUAL");
    write(
      "index.html",
      "<title>Guides</title>" +
        '<object title="A > B" data="./handbook.html"></object>' +
        '<link data-rel="canonical" rel="preload" as="fetch" crossorigin href="./manual.html">' +
        '<script type="module" src="/src/main.js"></script>',
    );
    write("src/main.js", "document.body.dataset.ready = 'yes';\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    await build(
      config({
        plugins: [amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          minify: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/docs/handbook\\.html$");
    expect(sources).toContain("^/docs/manual\\.html$");
  }, 240_000);

  it("an unused export's file reference never claims its template", async () => {
    // One module exports two file references, and the app imports only
    // `current`. The archive's reference dies with its tree-shaken statement,
    // so its emitted template stays the renderer's while the used export
    // keeps its exact file.
    write(
      "src/main.js",
      'import { current } from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const guides = {
      name: "guides",
      enforce: "pre" as const,
      transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/report.source.mjs")) return;
        const emit = (fileName: string, source: string) =>
          (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName,
            source,
          });
        const a = emit("books/current.html", "CURRENT GUIDE");
        const b = emit("books/archive.html", "ARCHIVE TEMPLATE");
        return (
          "export const current=import.meta.ROLLUP_FILE_URL_" +
          a +
          ";export const previous=import.meta.ROLLUP_FILE_URL_" +
          b
        );
      },
    };
    await build(
      config({
        plugins: [guides, amplify()],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/books/current\\.html$");
    expect(sources).not.toContain("^/books/archive\\.html$");
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "books", "current.html"),
        "utf8",
      ),
    ).toBe("CURRENT GUIDE");
  }, 240_000);

  it("a producer registered after the adapter keeps its download live", async () => {
    // The reference appears in the module's final code, which a post-order
    // transform from a later plugin still shapes. The evidence reads the
    // module graph at bundle time, so plugin order cannot hide a live
    // download.
    write(
      "src/main.js",
      'import current from "./report.source.mjs";\nwindow.x = current;\n',
    );
    write("src/report.source.mjs", "export default 'placeholder'\n");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const lateGuides = {
      name: "late-guides",
      enforce: "post" as const,
      transform: {
        order: "post" as const,
        handler(this: unknown, _code: string, id: string) {
          if (!id.endsWith("/report.source.mjs")) return;
          const ref = (this as { emitFile(file: object): string }).emitFile({
            type: "asset",
            fileName: "books/current.html",
            source: "CURRENT GUIDE",
          });
          return "export default import.meta.ROLLUP_FILE_URL_" + ref;
        },
      },
    };
    await build(
      config({
        plugins: [amplify(), lateGuides],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client", minify: false },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/books/current\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "books", "current.html"),
        "utf8",
      ),
    ).toBe("CURRENT GUIDE");
  }, 240_000);

  it("parallel environments keep each other's live references", async () => {
    // A client and a server-side feed transform the same module concurrently
    // under builder.sharedPlugins. The evidence reads each build's own module
    // graph at bundle time, so one environment's module never displaces the
    // other's.
    write(
      "src/main.js",
      'import current from "./shared-guide.mjs";\nwindow.x = current;\n',
    );
    write("src/shared-guide.mjs", "export default 'placeholder'\n");
    write(
      "src/feed.mjs",
      'import current from "./shared-guide.mjs";\nexport default current;\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const marks = new Map<string, { done: () => void; wait: Promise<void> }>();
    const signal = (key: string) => {
      let item = marks.get(key);
      if (!item) {
        let done!: () => void;
        const wait = new Promise<void>((resolve) => (done = resolve));
        item = { done, wait };
        marks.set(key, item);
      }
      return item;
    };
    const guides = {
      name: "guide-editions",
      enforce: "pre" as const,
      async transform(this: unknown, _code: string, id: string) {
        if (!id.endsWith("/shared-guide.mjs")) return;
        const client =
          (this as { environment?: { name?: string } }).environment?.name ===
          "client";
        if (!client) await signal("client-render").wait;
        if (!client) return 'export default "daily feed"';
        const ref = (this as { emitFile(file: object): string }).emitFile({
          type: "asset",
          fileName: "books/current.html",
          source: "CURRENT GUIDE",
        });
        return "export default import.meta.ROLLUP_FILE_URL_" + ref;
      },
    };
    const schedule = {
      name: "renderer-scheduling",
      enforce: "post" as const,
      async renderStart(this: unknown) {
        const name = (this as { environment?: { name?: string } }).environment
          ?.name;
        if (name === "client") {
          signal("client-render").done();
          await signal("server-render").wait;
        } else if (name === "feeds") {
          signal("server-render").done();
        }
      },
    };
    const builder = await createBuilder(
      config({
        plugins: [guides, amplify(), schedule],
        assetsInlineLimit: 0,
        build: { minify: false },
        environments: {
          client: { build: { outDir: "dist/client" } },
          feeds: {
            consumer: "server",
            build: {
              ssr: true,
              outDir: "dist/feeds",
              rollupOptions: {
                input: path.join(root, "src", "feed.mjs"),
                output: { entryFileNames: "feed.mjs" },
              },
            },
          },
        },
        builder: { sharedPlugins: true },
      }),
    );
    await Promise.all([
      builder.build(builder.environments.client),
      builder.build(builder.environments.feeds),
    ]);
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/books/current\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "books", "current.html"),
        "utf8",
      ),
    ).toBe("CURRENT GUIDE");
  }, 240_000);

  it("a named generator template never revives a retired download", async () => {
    // Plugins can supply the same `name` metadata as Vite's pipeline, and
    // Vite 8's per-chunk record lingers across watch rebuilds. Neither is a
    // consumer, so the retired route belongs to the renderer.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        (p === "download"
          ? 'import url from "../docs-src/help.html?url";\ndocument.body.dataset.download = url;\n'
          : "") + `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const namedTemplate = {
      name: "help-template",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return;
          }
          delete bundle["docs/help.html"];
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/help.html",
            name: "help-template.html",
            source: "<main>Unfilled shell</main>",
          });
        },
      },
    };
    phase("download");
    const watcher = await build(
      config({
        plugins: [namedTemplate, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute() && clientHas("phase-download"));
      phase("template");
      await waitFor(() => clientHas("phase-template") && !helpDocRoute());
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "docs", "help.html"),
          "utf8",
        ),
      ).toContain("Unfilled");
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a live site menu's link never claims a retired route", async () => {
    // A plugin-generated menu module exporting "/docs/help.html" is
    // navigation, not consumption, even while Vite 8's stale per-chunk record
    // still lists the name.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        (p === "download"
          ? 'import url from "../docs-src/help.html?url";\ndocument.body.dataset.download = url;\n'
          : "") +
          'import { link } from "virtual:site-menu";\ndocument.body.dataset.route = link;\n' +
          `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const menu = {
      name: "site-menu",
      resolveId(id: string) {
        if (id === "virtual:site-menu") return "\0site-menu";
      },
      load(id: string) {
        if (id === "\0site-menu") {
          return 'export const link = "/docs/help.html";';
        }
      },
    };
    const template = {
      name: "help-template",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          if (
            fs
              .readFileSync(path.join(root, "src", "main.js"), "utf8")
              .includes("phase-download")
          ) {
            return;
          }
          delete bundle["docs/help.html"];
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "views/help.txt",
            source: "<main>Unfilled shell</main>",
          });
        },
      },
    };
    phase("download");
    const watcher = await build(
      config({
        plugins: [menu, template, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const helpDocRoute = () =>
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => helpDocRoute() && clientHas("phase-download"));
      phase("template");
      await waitFor(() => clientHas("phase-template") && !helpDocRoute());
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a template sharing the download's source keeps the renderer's route", async () => {
    // One source file produces two emitted html files. The live `?url`
    // module resolves to the output it consumes. The other file's identical
    // source attribution earns it no static route.
    write("forms/guide.html", "<article>Edition one</article>");
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const phase = (p: string) =>
      write(
        "src/main.js",
        'import u from "../forms/guide.html?url";\nwindow.guide = u;\n' +
          `document.body.dataset.edition = "phase-${p}";\n`,
      );
    const two = () =>
      fs
        .readFileSync(path.join(root, "forms", "guide.html"), "utf8")
        .includes("two");
    const archivePage = {
      name: "archive-page",
      generateBundle: {
        order: "post" as const,
        handler(this: unknown) {
          if (!two()) return;
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "archive/guide.html",
            originalFileName: "forms/guide.html",
            source: "<main>Archive template</main>",
          });
        },
      },
    };
    phase("one");
    const watcher = await build(
      config({
        plugins: [archivePage, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: {
              assetFileNames: () =>
                two() ? "downloads/guide.html" : "archive/guide.html",
              entryFileNames: "assets/entry.js",
            },
          },
        },
      }),
    );
    const routed = (name: string) =>
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === `^/${name}/guide\\.html$`,
      );
    const clientHas = (marker: string) => {
      const file = path.join(root, ".amplify", "static", "assets", "entry.js");
      return (
        fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(marker)
      );
    };
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => clientHas("phase-one") && routed("archive"));
      write("forms/guide.html", "<article>Edition two</article>");
      phase("two");
      await waitFor(() => clientHas("phase-two") && routed("downloads"));
      expect(routed("archive")).toBe(false);
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "downloads", "guide.html"),
          "utf8",
        ),
      ).toContain("Edition two");
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "archive", "guide.html"),
          "utf8",
        ),
      ).toContain("Archive template");
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("a shared helper chunk never revives a dropped worker's documents", async () => {
    // Two workers lazily import one formatting helper, and only the service
    // worker survives tree-shaking. The helper chunk is named by the live
    // worker's code, but liveness flows from entries toward imports, so the
    // dropped sales worker's documents stay the renderer's.
    write(
      "shared/normalize.js",
      "export const lookup = (v) => String(v).trim();\n",
    );
    write("sales/sales.html", "<article>sales guide</article>");
    write("service/service.html", "<article>service guide</article>");
    write(
      "sales/job.js",
      'import url from "./sales.html?url";\nself.onmessage = async () => {\n  const { lookup } = await import("../shared/normalize.js");\n  self.postMessage(lookup(url));\n};\n',
    );
    write(
      "service/job.js",
      'import url from "./service.html?url";\nself.onmessage = async () => {\n  const { lookup } = await import("../shared/normalize.js");\n  self.postMessage(lookup(url));\n};\n',
    );
    write(
      "src/catalogue.js",
      'export const label = "catalogue";\nexport const openSales = () =>\n  new Worker(new URL("../sales/job.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "src/main.js",
      'import { label } from "./catalogue.js";\ndocument.body.dataset.label = label;\nnew Worker(new URL("../service/job.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const salesTemplate = {
      name: "department-pages",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          delete bundle["docs/sales.html"];
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/sales.html",
            originalFileName: "views/sales.txt",
            source: "<main>Unfilled sales page</main>",
          });
        },
      },
    };
    await build(
      config({
        plugins: [salesTemplate, amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              entryFileNames: "jobs/[name]-[hash].js",
              chunkFileNames: "jobs/[name]-[hash].js",
              assetFileNames: "docs/[name][extname]",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/docs/service\\.html$");
    expect(sources).not.toContain("^/docs/sales\\.html$");
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "docs", "service.html"),
        "utf8",
      ),
    ).toBe("<article>service guide</article>");
  }, 240_000);

  it("a byte-rewriting optimizer keeps a worker's download routed", async () => {
    // A post-order pass reflows the re-emitted worker asset, so the recorded
    // inner code is not a substring of it. The worker's path-shaped literals
    // survive any such rewrite and keep the association.
    write("docs-src/policy.html", "<article>Employee benefits</article>");
    write(
      "src/worker.js",
      'import policy from "../docs-src/policy.html?url";\nself.onmessage = () => self.postMessage(policy);\n',
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const reflow = {
      name: "release-optimizer",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          for (const item of Object.values(bundle)) {
            const asset = item as {
              type?: string;
              fileName?: string;
              source?: unknown;
            };
            if (asset.type !== "asset" || !asset.fileName?.endsWith(".js")) {
              continue;
            }
            const text =
              typeof asset.source === "string"
                ? asset.source
                : Buffer.from(asset.source as Uint8Array).toString("utf8");
            asset.source = text.replace(/\s*\n\s*/g, "").replace("=", " = ");
          }
        },
      },
    };
    await build(
      config({
        plugins: [reflow, amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/policy\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("a license footer keeps a worker's download routed", async () => {
    // A post-order hook appends a constant comment to the worker's inner
    // chunk and to the re-emitted outer asset. The association is
    // containment, not byte equality.
    write("docs-src/policy.html", "<article>Employee benefits</article>");
    write(
      "src/worker.js",
      `import policy from "../docs-src/policy.html?url";
self.onmessage = () => self.postMessage(policy);
`,
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const license = "\n/* Copyright Example Publishing */\n";
    const innerFooter = {
      name: "worker-license",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          for (const item of Object.values(bundle)) {
            const chunk = item as { type?: string; code?: string };
            if (chunk.type === "chunk" && typeof chunk.code === "string") {
              chunk.code += license;
            }
          }
        },
      },
    };
    const outerFooter = {
      name: "release-license",
      generateBundle: {
        order: "post" as const,
        handler(_options: unknown, bundle: Record<string, unknown>) {
          for (const item of Object.values(bundle)) {
            const asset = item as {
              type?: string;
              fileName?: string;
              source?: unknown;
            };
            if (asset.type !== "asset" || !asset.fileName?.endsWith(".js")) {
              continue;
            }
            const text =
              typeof asset.source === "string"
                ? asset.source
                : Buffer.from(asset.source as Uint8Array).toString("utf8");
            asset.source = text + license;
          }
        },
      },
    };
    await build(
      config({
        plugins: [outerFooter, amplify()],
        assetsInlineLimit: 0,
        worker: {
          format: "es",
          plugins: () => [innerFooter],
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name]-[hash].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      }),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/policy\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "docs", "policy.html"),
        "utf8",
      ),
    ).toBe("<article>Employee benefits</article>");
  }, 240_000);

  it("a no-op renderBuiltUrl callback never revives an eliminated worker", async () => {
    // The callback observes the unused parent's child while Vite builds the
    // eliminated feature. The observation's host is that inner chunk, which
    // is not part of the running app, so it does not count as a reference
    // and the generator's template stays the renderer's.
    write("docs-src/help.html", "<p>Downloadable help form</p>");
    write(
      "src/child.js",
      `import doc from "../docs-src/help.html?url";
self.onmessage = () => self.postMessage(doc);
`,
    );
    write(
      "src/parent.js",
      `self.onmessage = () => {
  const child = new Worker(new URL("./child.js", import.meta.url), { type: "module" });
  child.onmessage = (e) => self.postMessage(e.data);
  child.postMessage("read");
};
`,
    );
    write(
      "src/library.js",
      `export const exportDocument = () =>
  new Worker(new URL("./parent.js", import.meta.url), { type: "module" });
export const label = "Help desk ready";
`,
    );
    write(
      "src/main.js",
      `import { label } from "./library.js";
document.body.dataset.label = label;
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const template = {
      name: "page-templates",
      generateBundle: {
        order: "post" as const,
        handler(
          this: unknown,
          _options: unknown,
          bundle: Record<string, unknown>,
        ) {
          delete bundle["docs/help.html"];
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "docs/help.html",
            originalFileName: "views/help.txt",
            source: "<main>Unfilled shell</main>",
          });
        },
      },
    };
    await build(
      config({
        plugins: [template, amplify()],
        assetsInlineLimit: 0,
        experimental: {
          renderBuiltUrl() {
            return undefined;
          },
        },
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: "docs/[name][extname]",
              entryFileNames: "jobs/[name].js",
            },
          },
        },
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      } as InlineConfig),
    );
    expect(
      readManifest().routes.some(
        (route: { source: string }) => route.source === "^/docs/help\\.html$",
      ),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "docs", "help.html"),
        "utf8",
      ),
    ).toBe("<main>Unfilled shell</main>");
  }, 240_000);

  it("drops a removed download's route even when the replacement carries metadata", async () => {
    // Vite 8's per-chunk reference map lingers across watch rebuilds. A
    // replacement template with source metadata must not borrow the stale
    // reference. The chunk code is the current-cycle witness.
    write("contact.html", "<p>Downloadable contact form</p>");
    write(
      "src/main.js",
      `import url from "../contact.html?url";
console.log(url);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    write("templates-src/layout.txt", "shell");
    const decoyWhenAbsent = {
      name: "contact-decoy",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (!bundle["templates/contact.html"]) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "templates/contact.html",
            originalFileName: "templates-src/layout.txt",
            source: "<p>Shell for renderer</p>",
          });
        }
      },
    };
    const watcher = await build(
      config({
        plugins: [decoyWhenAbsent, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "templates/[name][extname]" },
          },
        },
      }),
    );
    const contactRoute = () =>
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("contact"),
      );
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => contactRoute());
      write("src/main.js", 'console.log("render mode");\n');
      await waitFor(() => {
        const deployed = path.join(
          root,
          ".amplify",
          "static",
          "templates",
          "contact.html",
        );
        return (
          fs.existsSync(deployed) &&
          fs.readFileSync(deployed, "utf8").includes("Shell") &&
          !contactRoute()
        );
      });
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("routes a download a plugin emits and references through ROLLUP_FILE_URL", async () => {
    // A genuine reference can exist with no source provenance at all. The
    // bundler's own per-render file references carry it.
    const docPlugin = {
      name: "doc-url",
      buildStart(this: { emitFile(file: object): string }) {
        (docPlugin as unknown as { refId: string }).refId = this.emitFile({
          type: "asset",
          fileName: "downloads/summary.html",
          source: "<main>generated article</main>",
        });
      },
      resolveId(id: string) {
        if (id === "virtual:doc-url") return "\0virtual:doc-url";
        return undefined;
      },
      load(id: string) {
        if (id === "\0virtual:doc-url") {
          return `export default import.meta.ROLLUP_FILE_URL_${(docPlugin as unknown as { refId: string }).refId};`;
        }
        return undefined;
      },
    } as unknown as import("vite").Plugin;
    write(
      "src/main.js",
      `import doc from "virtual:doc-url";
console.log(doc);
`,
    );
    write(
      "index.html",
      '<html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
    );
    await build(
      config({
        plugins: [docPlugin, amplify({ ssr: true })],
        build: { outDir: "dist/client" },
      }),
    );
    await build(ssrConfig());
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/summary\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "downloads", "summary.html"),
        "utf8",
      ),
    ).toBe("<main>generated article</main>");
  }, 240_000);

  it("deploys a renderer-emitted ROLLUP_FILE_URL download", async () => {
    const docPlugin = {
      name: "doc-url-ssr",
      buildStart(this: { emitFile(file: object): string }) {
        (docPlugin as unknown as { refId: string }).refId = this.emitFile({
          type: "asset",
          fileName: "downloads/report.html",
          source: "<main>server article</main>",
        });
      },
      resolveId(id: string) {
        if (id === "virtual:report-url") return "\0virtual:report-url";
        return undefined;
      },
      load(id: string) {
        if (id === "\0virtual:report-url") {
          return `export default import.meta.ROLLUP_FILE_URL_${(docPlugin as unknown as { refId: string }).refId};`;
        }
        return undefined;
      },
    } as unknown as import("vite").Plugin;
    write(
      "src-server/handler.mjs",
      `import reportUrl from "virtual:report-url";
export default async () => new Response(reportUrl);
`,
    );
    await build(
      config({
        plugins: [docPlugin, amplify({ ssr: true })],
        build: {
          ssr: "src-server/handler.mjs",
          outDir: "dist/server",
          ssrEmitAssets: true,
          rollupOptions: { output: { entryFileNames: "handler.mjs" } },
        },
      }),
    );
    await build(clientConfig());
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "downloads", "report.html"),
        "utf8",
      ),
    ).toBe("<main>server article</main>");
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/report\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("serves an html document only the built markup references", async () => {
    // A `<link rel="preload" as="fetch">` (or `<object data>`) is a real
    // reference to the emitted document, but it lives in the built HTML and
    // no chunk's code mentions the URL. The current build's markup is part
    // of the reference corpus.
    write("help/guide.html", "<article>Read me</article>");
    write(
      "index.html",
      '<title>Reader</title><link id="doc" rel="preload" as="fetch" href="./help/guide.html"><script type="module" src="/src/main.js"></script>',
    );
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        build: {
          outDir: "dist/client",
          assetsInlineLimit: 0,
          rollupOptions: {
            output: { assetFileNames: "downloads/[name][extname]" },
          },
        },
      }),
    );
    await build(ssrConfig());
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/guide\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "downloads", "guide.html"),
        "utf8",
      ),
    ).toBe("<article>Read me</article>");
  }, 240_000);

  it("serves an html document only a stylesheet references", async () => {
    // A CSS custom property can carry the document's URL, which the consumer
    // reads with getComputedStyle. The reference lives in the built CSS.
    write("help/guide.html", "<article>Read me</article>");
    write("theme.css", ':root{--help-doc:url("./help/guide.html")}');
    write(
      "index.html",
      '<title>Reader</title><link rel="stylesheet" href="./theme.css"><script type="module" src="/src/main.js"></script>',
    );
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        build: {
          outDir: "dist/client",
          assetsInlineLimit: 0,
          rollupOptions: {
            output: { assetFileNames: "downloads/[name][extname]" },
          },
        },
      }),
    );
    await build(ssrConfig());
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/guide\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("keeps an inline worker's URL download routed", async () => {
    // A `?worker&inline` worker's files never reach the outer bundle, so no
    // shipped owner file can witness its references. Its inner build ran in
    // this cycle, which shows the worker ships.
    write("help/guide.html", "<article>Read me</article>");
    write(
      "src/job.mjs",
      'import url from "../help/guide.html?url";\nself.onmessage = () => self.postMessage(url);\n',
    );
    write(
      "src/main.js",
      'import WorkerClass from "./job.mjs?worker&inline";\nnew WorkerClass();\n',
    );
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        worker: {
          format: "es",
          rollupOptions: {
            output: { assetFileNames: "downloads/[name][extname]" },
          },
        },
        build: {
          outDir: "dist/client",
          assetsInlineLimit: 0,
          rollupOptions: {
            output: { assetFileNames: "downloads/[name][extname]" },
          },
        },
      }),
    );
    await build(ssrConfig());
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/guide\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "downloads", "guide.html"),
        "utf8",
      ),
    ).toBe("<article>Read me</article>");
  }, 240_000);

  it("serves a default-named document beside its consumer under a relative base", async () => {
    // With `base: './'` and Vite's default asset naming, the JS and the
    // document land in the same assets/ directory, and the generated code
    // references the bare sibling filename with no directory and no `./`.
    // The spelling resolves from the consumer's own output directory.
    write(
      "forms/handbook.html",
      `<article>Travel guidelines. ${"Pack light. ".repeat(400)}</article>`,
    );
    write(
      "src/main.js",
      'window.docURL = new URL("../forms/handbook.html", import.meta.url).pathname;\n',
    );
    await build(
      config({
        base: "./",
        plugins: [amplify({ ssr: true })],
        build: { outDir: "dist/client" },
      }),
    );
    await build(ssrConfig());
    const deployed = fs
      .readdirSync(path.join(root, ".amplify", "static", "assets"))
      .find((name) => /^handbook-[^/]+\.html$/.test(name));
    expect(deployed).toBeDefined();
    expect(
      readManifest().routes.some(
        (route: { source: string; target?: { kind?: string } }) =>
          route.target?.kind === "static" &&
          new RegExp(route.source).test(`/assets/${deployed}`),
      ),
    ).toBe(true);
  }, 240_000);

  it("routes a download whose URL a renderBuiltUrl callback computes at runtime", async () => {
    // `experimental.renderBuiltUrl` can emit a runtime expression that never
    // writes the asset's output path into the code. No textual spelling
    // exists, so the bundler's own fresh reference record is the evidence.
    write("forms/handbook.html", "<article>Travel handbook</article>");
    write(
      "src/main.js",
      'window.docURL = new URL("../forms/handbook.html", import.meta.url).pathname;\n',
    );
    write(
      "index.html",
      '<!doctype html><title>Documents</title><script>globalThis.documentURL=(key)=>new URL("/downloads/"+key,location.href).href</script><script type="module" src="/src/main.js"></script>',
    );
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        experimental: {
          renderBuiltUrl(filename: string, { hostType }: { hostType: string }) {
            if (hostType === "js" && filename.endsWith(".html")) {
              return {
                runtime: `globalThis.documentURL(${JSON.stringify(filename.split("/").pop())})`,
              };
            }
            return undefined;
          },
        },
        build: {
          outDir: "dist/client",
          assetsInlineLimit: 0,
          rollupOptions: {
            output: { assetFileNames: "downloads/[name][extname]" },
          },
        },
      } as InlineConfig),
    );
    await build(ssrConfig());
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/downloads/handbook\\.html$",
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "downloads", "handbook.html"),
        "utf8",
      ),
    ).toBe("<article>Travel handbook</article>");
  }, 240_000);

  it("routes a relative-base download whose name Vite percent-escapes", async () => {
    // With `base: './'`, Vite writes the asset's URL into the chunk with only
    // `%` escaped (its partial encoding), so the spelling sits between the
    // raw name and encodeURI. Every emitted spelling is a candidate.
    write("forms/doc.html", "<article>Season 50% off</article>");
    write(
      "src/main.js",
      'const doc = new URL("../forms/doc.html", import.meta.url);\nconsole.log(doc.href);\n',
    );
    await build(
      config({
        base: "./",
        plugins: [amplify({ ssr: true })],
        build: {
          outDir: "dist/client",
          assetsInlineLimit: 0,
          rollupOptions: {
            output: {
              entryFileNames: "scripts/[name].js",
              assetFileNames: () => "documents/Season 50% off[extname]",
            },
          },
        },
      }),
    );
    await build(ssrConfig());
    const deployed = path.join(
      root,
      ".amplify",
      "static",
      "documents",
      "Season 50% off.html",
    );
    expect(fs.readFileSync(deployed, "utf8")).toBe(
      "<article>Season 50% off</article>",
    );
    const requested = "/documents/Season%2050%25%20off.html";
    const matched = readManifest().routes.find((route: { source: string }) =>
      new RegExp(route.source).test(requested),
    );
    expect(matched?.target?.kind).toBe("static");
  }, 240_000);

  it("routes every URL-referenced html document ahead of the page server", async () => {
    // `new URL(..., import.meta.url)` and a `?url` import from outside the
    // Vite root never show up as `?url` module-graph ids, but the bundle's
    // own per-chunk referenced-asset record lists them.
    const site = path.join(root, "site");
    write("site/documents/direct.html", "<main>direct receipt</main>");
    write("shared/outside.html", "<main>outside receipt</main>");
    write(
      "site/index.html",
      '<html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
    );
    write(
      "site/src/main.js",
      `import outside from "../../shared/outside.html?url";
const direct = new URL("../documents/direct.html", import.meta.url);
console.log(outside, direct.href);
`,
    );
    write(
      "site/src-server/handler.mjs",
      'export default async () => new Response("RENDERED", { headers: { "content-type": "text/html" } });\n',
    );
    const siteConfig = (overrides: InlineConfig): InlineConfig => ({
      ...config(overrides),
      root: site,
    });
    await build(
      siteConfig({
        plugins: [amplify({ ssr: true })],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "documents/[name][extname]" },
          },
        },
      }),
    );
    await build(
      siteConfig({
        plugins: [amplify({ ssr: true })],
        build: {
          ssr: "src-server/handler.mjs",
          outDir: "dist/server",
          rollupOptions: { output: { entryFileNames: "handler.mjs" } },
        },
      }),
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/documents/direct\\.html$");
    expect(sources).toContain("^/documents/outside\\.html$");
    expect(
      sources.some((source: string) => source.includes("index\\.html")),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "documents", "outside.html"),
        "utf8",
      ),
    ).toBe("<main>outside receipt</main>");
  }, 240_000);

  it("deploys a document the renderer references from outside the Vite root", async () => {
    // The renderer imports the document with `?url` from outside the Vite
    // root. The SSR build's own referenced-asset record keeps the emitted
    // document in the deployed inventory.
    const site = path.join(root, "site");
    write("shared/receipt.html", "<main>sibling receipt</main>");
    write(
      "site/index.html",
      '<html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
    );
    write("site/src/main.js", 'console.log("app");\n');
    write(
      "site/src-server/handler.mjs",
      `import receipt from "../../shared/receipt.html?url";
export default async () => new Response(receipt);
`,
    );
    const siteConfig = (overrides: InlineConfig): InlineConfig => ({
      ...config(overrides),
      root: site,
    });
    await build(
      siteConfig({
        plugins: [amplify({ ssr: true })],
        assetsInlineLimit: 0,
        build: {
          ssr: "src-server/handler.mjs",
          outDir: "dist/server",
          ssrEmitAssets: true,
          rollupOptions: {
            output: {
              entryFileNames: "handler.mjs",
              assetFileNames: "documents/[name][extname]",
            },
          },
        },
      }),
    );
    await build(
      siteConfig({
        plugins: [amplify({ ssr: true })],
        build: { outDir: "dist/client" },
      }),
    );
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "documents", "receipt.html"),
        "utf8",
      ),
    ).toBe("<main>sibling receipt</main>");
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/documents/receipt\\.html$",
      ),
    ).toBe(true);
  }, 240_000);

  it("routes a document a Web Worker hands out by URL", async () => {
    // The worker's inner build records the reference, and the outer bundle
    // re-emits the document with the chunk metadata stripped.
    write("documents/manual.html", "<main>worker manual</main>");
    write(
      "src/worker.js",
      `import manual from "../documents/manual.html?url";
self.onmessage = () => self.postMessage(manual);
`,
    );
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    write(
      "index.html",
      '<html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
    );
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        assetsInlineLimit: 0,
        build: { outDir: "dist/client" },
      }),
    );
    await build(ssrConfig());
    const manual = fs
      .readdirSync(path.join(root, ".amplify", "static", "assets"))
      .find((name) => name.includes("manual") && name.endsWith(".html"));
    expect(manual).toBeDefined();
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("manual"),
      ),
    ).toBe(true);
  }, 240_000);

  it("keeps a template that shares its source with a real download", async () => {
    // Ownership is per emitted file. The genuine `?url` import's output gets
    // a static route, and a template a plugin emitted from the same source
    // file stays the renderer's.
    write("forms/receipt.html", "<main>download receipt</main>");
    write(
      "src/main.js",
      `import receipt from "../forms/receipt.html?url";
console.log(receipt);
`,
    );
    write(
      "index.html",
      '<html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
    );
    const templates = {
      name: "shared-source-template",
      generateBundle(this: unknown) {
        (this as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "views/receipt.html",
          originalFileName: "forms/receipt.html",
          source: "<main><!--body--></main>",
        });
      },
    };
    await build(
      config({
        plugins: [templates, amplify({ ssr: true })],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          rollupOptions: {
            output: { assetFileNames: "files/[name][extname]" },
          },
        },
      }),
    );
    await build(ssrConfig());
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/files/receipt\\.html$");
    expect(sources.some((source: string) => source.includes("views"))).toBe(
      false,
    );
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "static", "views", "receipt.html"),
      ),
    ).toBe(true);
  }, 240_000);

  it("leaves plugin-emitted html with source metadata to the renderer", async () => {
    // A plugin emits a template and supplies `originalFileName` for
    // provenance. No module imports it with ?url, so it is a template the
    // renderer owns. Only a real URL import earns a static route.
    write("pages/contact.html", "<main><!--app-html--></main>");
    const templates = {
      name: "contact-templates",
      generateBundle(this: unknown) {
        (this as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "templates/contact.html",
          originalFileName: "pages/contact.html",
          source: fs.readFileSync(
            path.join(root, "pages/contact.html"),
            "utf8",
          ),
        });
      },
    };
    await build(
      config({
        plugins: [templates, amplify({ ssr: true })],
        build: { outDir: "dist/client" },
      }),
    );
    await build(ssrConfig());
    const manifest = readManifest();
    expect(
      manifest.routes.some((route: { source: string }) =>
        route.source.includes("contact"),
      ),
    ).toBe(false);
    // The template ships with the static files (the compute can read it),
    // but its URL belongs to the renderer.
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "static", "templates", "contact.html"),
      ),
    ).toBe(true);
    const page = await packagedComputeAnswer("/templates/contact.html");
    expect(page.body).toContain("RENDERED /templates/contact.html");
  }, 120_000);

  it("drops a ?url html route when a watch rebuild removes the import", async () => {
    // The URL-asset evidence must come from the active build cycle. A watch
    // rebuild that removes the import, while a plugin emits a renderer
    // template at the same output path, must hand the URL back to the page
    // server.
    write("contact.html", "<p>Downloadable contact form</p>");
    write(
      "src/main.js",
      `import url from "../contact.html?url";
console.log(url);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const shellWhenAbsent = {
      name: "contact-template-shell",
      generateBundle(
        this: unknown,
        _options: unknown,
        bundle: Record<string, unknown>,
      ) {
        if (!bundle["templates/contact.html"]) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "templates/contact.html",
            source: "<p>Shell for renderer</p>",
          });
        }
      },
    };
    const watcher = await build(
      config({
        plugins: [shellWhenAbsent, amplify()],
        assetsInlineLimit: 0,
        build: {
          outDir: "dist/client",
          watch: {},
          rollupOptions: {
            output: { assetFileNames: "templates/[name][extname]" },
          },
        },
      }),
    );
    const contactRoute = () =>
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("contact"),
      );
    const waitFor = async (want: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (want()) return;
        } catch {
          // manifest mid-write
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("timed out waiting for the watch rebuild");
    };
    try {
      await waitFor(() => {
        const deployed = path.join(
          root,
          ".amplify",
          "static",
          "templates",
          "contact.html",
        );
        return (
          fs.existsSync(deployed) &&
          fs.readFileSync(deployed, "utf8").includes("Downloadable") &&
          contactRoute()
        );
      });
      // The import goes away and the plugin's shell takes the same output path.
      write("src/main.js", 'console.log("render mode");\n');
      await waitFor(() => {
        const deployed = path.join(
          root,
          ".amplify",
          "static",
          "templates",
          "contact.html",
        );
        return (
          fs.existsSync(deployed) &&
          fs.readFileSync(deployed, "utf8").includes("Shell") &&
          !contactRoute()
        );
      });
    } finally {
      await (watcher as unknown as { close(): Promise<void> }).close();
    }
  }, 240_000);

  it("packages ssr.include files the handler selects at runtime", async () => {
    // A template picked from a request value is invisible to any static
    // trace, so `include` declares it.
    write("templates/receipt.hbs", "RECEIPT_TEMPLATE");
    write("templates/invoices/overview (EU).hbs", "EU_TEMPLATE");
    write(
      "src-server/handler.mjs",
      `import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export default async (request) => {
  const name = new URL(request.url).searchParams.get("name");
  if (!name) return new Response("probe");
  const dir = fileURLToPath(new URL("../../templates/", import.meta.url));
  return new Response(readFileSync(dir + name, "utf8"));
};
`,
    );
    const withInclude = (build: object) =>
      config({
        plugins: [amplify({ ssr: { include: ["templates"] } })],
        build,
      });
    await build(
      withInclude({
        ssr: "src-server/handler.mjs",
        outDir: "dist/server",
        rollupOptions: { output: { entryFileNames: "handler.mjs" } },
      }),
    );
    await build(withInclude({ outDir: "dist/client" }));

    const app = path.join(root, ".amplify", "compute", "ssr", "app");
    expect(fs.existsSync(path.join(app, "templates", "receipt.hbs"))).toBe(
      true,
    );
    expect(
      fs.existsSync(
        path.join(app, "templates", "invoices", "overview (EU).hbs"),
      ),
    ).toBe(true);
    const page = await packagedComputeAnswer("/render?name=receipt.hbs");
    expect(page.status).toBe(200);
    expect(page.body).toBe("RECEIPT_TEMPLATE");
  }, 120_000);

  it("serves dev pages through the handler while vite keeps its modules", async () => {
    write("src/main.js", 'console.log("hydrate");\n');
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [amplify({ ssr: { entry: "src-server/handler.mjs" } })],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    const page = await fetch(`${url}products/7`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("RENDERED /products/7");
    // Handler HTML goes through Vite's dev HTML transform, so the Vite
    // client (HMR) and plugin preambles (@vitejs/plugin-react) are injected
    // the way the SSR guide's transformIndexHtml step injects them.
    expect(html).toContain("/@vite/client");

    // Non-HTML responses pass through untouched.
    const posted = await fetch(`${url}submit`, {
      method: "POST",
      body: "payload",
    });
    expect(await posted.json()).toEqual({ echoed: "payload" });

    const moduleFile = await fetch(`${url}src/main.js`);
    expect(moduleFile.status).toBe(200);
    expect(await moduleFile.text()).toContain("hydrate");
  }, 60_000);

  it("previews the packaged handler from the manifest", async () => {
    await build(clientConfig());
    await build(ssrConfig());
    const server = await withoutVitest(() =>
      preview(
        config({
          plugins: [amplify({ ssr: true })],
          build: { outDir: "dist/client" },
          preview: { port: 0 },
        }),
      ),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0];
    const page = await fetch(`${url}anything/deep`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("RENDERED /anything/deep");
  }, 60_000);

  it("rejects two page owners: a routes ['/'] server plus amplify({ ssr })", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    await expect(build(clientConfig())).rejects.toThrow(/Keep one page server/);
  }, 60_000);

  it("multiplexes a declared prefix API with the handler in one compute", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    write("server.mjs", SERVER_SOURCE);
    await build(clientConfig());
    await build(ssrConfig());

    const manifest = readManifest();
    expect(Object.keys(manifest.compute)).toEqual(["api"]);
    expect(manifest.routes[0]).toMatchObject({
      source: "^/api(?:/.*)?$",
      target: { kind: "compute", computeName: "api" },
    });
    expect(manifest.routes.at(-1)).toMatchObject({
      source: "^/.*$",
      target: { kind: "compute", computeName: "api" },
    });

    // One packaged process answers both: the API behind its prefix, the
    // handler for everything else.
    const api = await packagedComputeAnswer("/api/hello");
    expect(api.status).toBe(200);
    expect(JSON.parse(api.body)).toMatchObject({ api: true, method: "GET" });
    const posted = await packagedComputeAnswer("/api/hello", {
      method: "POST",
    });
    expect(JSON.parse(posted.body)).toMatchObject({ method: "POST" });
    const page = await packagedComputeAnswer("/products/3");
    expect(page.status).toBe(200);
    expect(page.body).toContain("RENDERED /products/3");
  }, 60_000);

  it("withholds the multiplexed deployment when the API entrypoint is gone", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "missing-api.mjs", "routes": ["/api"] } } }',
    );
    await build(clientConfig());
    await build(ssrConfig());
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
      ),
    ).toBe(true);
  }, 60_000);

  it("serves the API child and the handler side by side in dev", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    write("server.mjs", SERVER_SOURCE);
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [amplify({ ssr: { entry: "src-server/handler.mjs" } })],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];

    const api = await fetch(`${url}api/hello`);
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ api: true });

    const page = await fetch(`${url}products/5`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("RENDERED /products/5");
  }, 60_000);

  it("rejects an ssr build that emits more than one entry", async () => {
    write("src-server/second.mjs", "export default () => new Response('x');\n");
    await expect(
      build(
        config({
          plugins: [amplify({ ssr: true })],
          build: {
            ssr: true,
            outDir: "dist/server",
            rollupOptions: {
              input: {
                handler: path.join(root, "src-server", "handler.mjs"),
                second: path.join(root, "src-server", "second.mjs"),
              },
            },
          },
        }),
      ),
    ).rejects.toThrow(/exactly one SSR entry/);
  }, 60_000);

  it("builds both halves in one command through builder mode", async () => {
    const builder = await createBuilder(
      config({
        plugins: [amplify({ ssr: true })],
        environments: {
          client: { build: { outDir: "dist/client" } },
          ssr: {
            build: {
              outDir: "dist/server",
              rollupOptions: {
                input: path.join(root, "src-server", "handler.mjs"),
                output: { entryFileNames: "handler.mjs" },
              },
            },
          },
        },
        builder: {},
      }),
    );
    await builder.buildApp();
    const page = await packagedComputeAnswer("/products/77");
    expect(page.status).toBe(200);
    expect(page.body).toContain("RENDERED /products/77");
  }, 120_000);

  it("resolves a single-element array input for dev", async () => {
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [amplify({ ssr: true })],
          environments: {
            ssr: {
              build: {
                rollupOptions: {
                  input: [path.join(root, "src-server", "handler.mjs")],
                },
              },
            },
          },
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    const page = await fetch(`${url}products/13`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("RENDERED /products/13");
  }, 60_000);

  it("loads a plugin-provided virtual entry in dev", async () => {
    const virtualPages = {
      name: "virtual-pages",
      resolveId(id: string) {
        if (id === "virtual:test-pages") return "\0virtual:test-pages";
      },
      load(id: string) {
        if (id === "\0virtual:test-pages") return HANDLER;
      },
    };
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [
            amplify({ ssr: { entry: "virtual:test-pages" } }),
            virtualPages,
          ],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    const page = await fetch(`${url}products/21`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("RENDERED /products/21");
  }, 60_000);

  it("packages CommonJS server output through the interop shapes", async () => {
    write(
      "src-server/handler-cjs.js",
      `export default {
  async fetch(request) {
    const url = new URL(request.url);
    return new Response("CJS " + url.pathname);
  },
};
export const appName = "store";
`,
    );
    await build(clientConfig());
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        build: {
          ssr: "src-server/handler-cjs.js",
          outDir: "dist/server",
          rollupOptions: {
            output: { format: "cjs", entryFileNames: "handler.cjs" },
          },
        },
      }),
    );
    const page = await packagedComputeAnswer("/products/11");
    expect(page.status).toBe(200);
    expect(page.body).toBe("CJS /products/11");
  }, 120_000);

  it("packages the client template a handler reads at runtime, ESM and CJS alike", async () => {
    write(
      "src-server/template-esm.js",
      `import { readFileSync } from "node:fs";
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const html = readFileSync(new URL("../client/index.html", import.meta.url), "utf8");
    return new Response(html + "<!--" + url.pathname + "-->", { headers: { "content-type": "text/html" } });
  },
};
`,
    );
    write(
      "src-server/template-cjs.js",
      `import { readFileSync } from "node:fs";
import path from "node:path";
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const html = readFileSync(path.join(__dirname, "../client/index.html"), "utf8");
    const clientDir = new URL("../client/", import.meta.url);
    const catalog = readFileSync(new URL("views/catalog.html", clientDir), "utf8");
    const deep = readFileSync(new URL("index.html", new URL("views/", clientDir)), "utf8");
    const edition = readFileSync(new URL("VERSION", new URL("meta/", clientDir)), "utf8");
    return new Response(html + catalog + deep + edition + "<!--" + url.pathname + "-->", { headers: { "content-type": "text/html" } });
  },
};
`,
    );
    await build(clientConfig());
    // Runtime-read files reached only through composed URLs: directory URLs
    // built separately (chained, too) from the names resolved against them,
    // one leaf extensionless.
    write("dist/client/views/catalog.html", "<ul>catalog</ul>");
    write("dist/client/views/index.html", "<ul>deep-view</ul>");
    write("dist/client/meta/VERSION", "edition-7");
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        build: {
          ssr: "src-server/template-esm.js",
          outDir: "dist/server",
          rollupOptions: { output: { entryFileNames: "handler.mjs" } },
        },
      }),
    );
    const esm = await packagedComputeAnswer("/products/1");
    expect(esm.status).toBe(200);
    expect(esm.body).toContain("home");

    // The CommonJS build routes the same read through the bundler's interop
    // shims, and the packaged compute must still carry the template.
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        build: {
          ssr: "src-server/template-cjs.js",
          outDir: "dist/server",
          rollupOptions: {
            output: { format: "cjs", entryFileNames: "handler.cjs" },
          },
        },
      }),
    );
    const cjs = await packagedComputeAnswer("/products/2");
    expect(cjs.status).toBe(200);
    expect(cjs.body).toContain("home");
    expect(cjs.body).toContain("catalog");

    // Minifiers rename the interop helpers and restructure the expressions.
    // The trace reads the template's relative string literal.
    for (const minify of [true, "terser"] as const) {
      await build(
        config({
          plugins: [amplify({ ssr: true })],
          build: {
            ssr: "src-server/template-cjs.js",
            outDir: "dist/server",
            minify,
            rollupOptions: {
              output: { format: "cjs", entryFileNames: "handler.cjs" },
            },
          },
        }),
      );
      const minified = await packagedComputeAnswer("/products/3");
      expect(minified.status).toBe(200);
      expect(minified.body).toContain("home");
      expect(minified.body).toContain("catalog");
      expect(minified.body).toContain("deep-view");
      expect(minified.body).toContain("edition-7");
    }
  }, 240_000);

  it("packages a 70-route split CommonJS app's template in both chunk layouts", async () => {
    // With one chunk directory per route, the trace's directory discovery
    // must still connect the shared mail-paths base to the receipt file name
    // living in another chunk.
    write("dist/client/mail/en/receipt.hbs", "RECEIPT_CONTENT");
    write(
      "src-server/mail-paths.mjs",
      'export const mailRoot = new URL("../client/mail/", import.meta.url);\n',
    );
    for (let route = 1; route <= 70; route++) {
      // Every route also reads a tariff through a composed ./data/ directory
      // beside its chunk. These 70 real discovered directories must not
      // exhaust the lookup budget before the localized mail path composes.
      write(
        `src-server/sections/s${route}/route.mjs`,
        route === 1
          ? 'import { readFileSync } from "node:fs";\nimport { mailRoot } from "../../mail-paths.mjs";\nconst tariff = readFileSync(new URL("tariff.csv", new URL("./data/", import.meta.url)), "utf8");\nexport const route = () => readFileSync(new URL("receipt.hbs", new URL("en/", mailRoot)), "utf8") + tariff;\n'
          : `import { readFileSync } from "node:fs";\nconst tariff = readFileSync(new URL("tariff.csv", new URL("./data/", import.meta.url)), "utf8");\nexport const route = () => "section-${route}:" + tariff;\n`,
      );
    }
    write(
      "src-server/pages.mjs",
      `const routes = import.meta.glob("./sections/*/route.mjs", { eager: true });
export default {
  async fetch() {
    const receipt = Object.values(routes)
      .map((m) => m.route())
      .find((value) => value.includes("RECEIPT"));
    return new Response(receipt ?? "missing", { headers: { "content-type": "text/html" } });
  },
};
`,
    );
    await build(clientConfig());
    // The client build empties dist/client, so write the template there again.
    write("dist/client/mail/en/receipt.hbs", "RECEIPT_CONTENT");
    const splitServerBuild = (
      layout: "perdir" | "flat",
      emptyOutDir: boolean,
    ) =>
      build(
        config({
          plugins: [amplify({ ssr: true })],
          build: {
            ssr: "src-server/pages.mjs",
            outDir: "dist/server",
            minify: "terser",
            emptyOutDir,
            rollupOptions: {
              output: {
                format: "cjs",
                entryFileNames: "pages.cjs",
                // Route chunks move under routes/. The shared paths chunk
                // stays at the top level so its runtime-relative URL holds.
                chunkFileNames: (chunk: { name: string }) =>
                  chunk.name.startsWith("route-")
                    ? layout === "perdir"
                      ? "routes/[name]/index.cjs"
                      : "routes/[name].cjs"
                    : "[name].cjs",
                manualChunks(id: string) {
                  if (id.includes("mail-paths")) return "mail-paths";
                  const match = /sections\/(s\d+)\//.exec(id);
                  if (match) return `route-${match[1]}`;
                  return undefined;
                },
              },
            },
          },
        }),
      );
    for (const layout of ["perdir", "flat"] as const) {
      await splitServerBuild(layout, true);
      // Each route's tariff sits beside its compiled chunk, as the app lays
      // it out at runtime. The rebuild below packages with the tariffs in
      // place.
      const routesDir = path.join(root, "dist", "server", "routes");
      for (const name of fs.readdirSync(routesDir)) {
        const dataDir =
          layout === "perdir"
            ? path.join(routesDir, name, "data")
            : path.join(routesDir, "data");
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(path.join(dataDir, "tariff.csv"), "rate,1\n");
      }
      await splitServerBuild(layout, false);
      const answer = await packagedComputeAnswer("/receipt");
      expect(answer.status, layout).toBe(200);
      expect(answer.body, layout).toContain("RECEIPT_CONTENT");
    }
  }, 360_000);

  it("imports a built entry whose file name needs URL encoding", async () => {
    await build(clientConfig());
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        build: {
          ssr: "src-server/handler.mjs",
          outDir: "dist/server",
          rollupOptions: {
            output: { entryFileNames: "views/store#price %sheet.mjs" },
          },
        },
      }),
    );
    const page = await packagedComputeAnswer("/products/8");
    expect(page.status).toBe(200);
    expect(page.body).toContain("RENDERED /products/8");
  }, 120_000);

  it("aborts the request signal when the dev client disconnects", async () => {
    const marker = path.join(root, "abort-marker.txt");
    write("src-server/slow.mjs", slowHandler(marker));
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [amplify({ ssr: { entry: "src-server/slow.mjs" } })],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    const controller = new AbortController();
    const pending = fetch(`${url}slow`, { signal: controller.signal }).catch(
      () => null,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    await pending;
    expect(await pollFor(() => fs.existsSync(marker), 5_000)).toBe(true);
  }, 60_000);

  it("aborts the packaged request when the client disconnects", async () => {
    const marker = path.join(root, "abort-marker-packaged.txt");
    write("src-server/slow.mjs", slowHandler(marker));
    await build(clientConfig());
    await build(ssrConfig("src-server/slow.mjs"));

    const [name, compute] = Object.entries(readManifest().compute)[0] as [
      string,
      { directory: string; entrypoint: string },
    ];
    const cwd = path.join(root, ".amplify", compute.directory);
    const port = await allocatePort();
    const child = await runDeclaredServer(
      root,
      { name, entrypoint: compute.entrypoint, routes: ["(packaged)"] },
      port,
      { info() {}, warn() {} },
      {
        entrypointOverride: path.join(cwd, compute.entrypoint),
        cwd,
        env: {
          AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`,
          AMPLIFY_APP_NAME: "local",
          AMPLIFY_ENVIRONMENT_NAME: "local",
          AMPLIFY_DEPLOYMENT_ID: "local",
        },
        omitEnv: ["VITEST", "VITEST_POOL_ID", "JEST_WORKER_ID"],
      },
    );
    try {
      const req = http.request({ host: "127.0.0.1", port, path: "/slow" });
      req.on("error", () => {});
      req.end();
      await new Promise((resolve) => setTimeout(resolve, 500));
      req.destroy();
      expect(await pollFor(() => fs.existsSync(marker), 5_000)).toBe(true);
    } finally {
      await child.stop();
    }
  }, 120_000);
});

async function pollFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

/** A handler whose /slow route reports its abort signal firing to a file. */
function slowHandler(marker: string): string {
  return `import { writeFileSync } from "node:fs";
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/slow") {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 8000);
        request.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          writeFileSync(${JSON.stringify(marker)}, "aborted");
          resolve();
        });
      });
      return new Response("done");
    }
    return new Response("<html><body>RENDERED " + url.pathname + "</body></html>", {
      headers: { "content-type": "text/html" },
    });
  },
};
`;
}

describe("amplify({ ssr }) follows the current API declaration", () => {
  const echoServer = (marker: string) => `import * as http from "node:http";
http.createServer((req, res) => { res.end("${marker} " + req.url); }).listen(Number(process.env.PORT), process.env.HOST);
`;
  const HANDLER = `export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/env-port") {
      return new Response(String(process.env.PORT ?? ""));
    }
    return new Response("RENDERED " + url.pathname, { status: 200 });
  },
};
`;
  const ssrConfig = () =>
    config({
      plugins: [amplify({ ssr: true })],
      build: {
        ssr: "src-server/handler.mjs",
        outDir: "dist/server",
        rollupOptions: { output: { entryFileNames: "handler.mjs" } },
      },
    });
  const clientConfig = () =>
    config({
      plugins: [amplify({ ssr: true })],
      build: { outDir: "dist/client" },
    });

  beforeEach(() => {
    write("src-server/handler.mjs", HANDLER);
  });

  it("a client rebuild repoints the wrapper at the changed declaration", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "api.mjs", "routes": ["/svc", "/inventory"] } } }',
    );
    write("api.mjs", echoServer("OLD"));
    await build(clientConfig());
    await build(ssrConfig());
    expect((await packagedComputeAnswer("/svc/cart")).body).toBe(
      "OLD /svc/cart",
    );

    // The declaration moves to a new entry and prefix, and only the client
    // half rebuilds. The packaged server must follow the declaration the
    // manifest routes were made from.
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "api-new.mjs", "routes": ["/warehouse"] } } }',
    );
    write("api-new.mjs", echoServer("NEW"));
    await build(clientConfig());

    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/warehouse(?:/.*)?$");
    expect(sources.join("\n")).not.toContain("svc");

    const warehouse = await packagedComputeAnswer("/warehouse/cart");
    expect(warehouse.body).toBe("NEW /warehouse/cart");
    const retired = await packagedComputeAnswer("/svc/cart");
    expect(retired.status).toBe(200);
    expect(retired.body).toContain("RENDERED /svc/cart");
    const page = await packagedComputeAnswer("/products/42");
    expect(page.body).toContain("RENDERED /products/42");
  }, 180_000);

  it("drops the remembered API when the declaration and its file are gone", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "api.mjs", "routes": ["/svc"] } } }',
    );
    write("api.mjs", echoServer("OLD"));
    await build(clientConfig());
    await build(ssrConfig());

    write("amplify.jsonc", "{}\n");
    fs.rmSync(path.join(root, "api.mjs"));
    await build(clientConfig());

    expect(Object.keys(readManifest().compute)).toEqual(["ssr"]);
    const page = await packagedComputeAnswer("/svc/anything");
    expect(page.status).toBe(200);
    expect(page.body).toContain("RENDERED /svc/anything");
  }, 180_000);

  it("withholds when the changed declaration's entrypoint is missing", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "api.mjs", "routes": ["/svc"] } } }',
    );
    write("api.mjs", echoServer("OLD"));
    await build(clientConfig());
    await build(ssrConfig());

    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "api-new.mjs", "routes": ["/warehouse"] } } }',
    );
    await build(clientConfig());
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
      ),
    ).toBe(true);
  }, 180_000);

  it("waits for an API that finishes binding after its module evaluates", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "async-api.mjs", "routes": ["/api"] } } }',
    );
    write("label.txt", "svc\n");
    write(
      "async-api.mjs",
      `import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
async function start() {
  const label = await readFile(new URL("./label.txt", import.meta.url), "utf8");
  createServer((req, res) => { res.end(label.trim() + " " + req.url); }).listen(Number(process.env.PORT), process.env.HOST);
}
void start();
`,
    );
    await build(clientConfig());
    await build(ssrConfig());

    const api = await packagedComputeAnswer("/api/ping");
    expect(api.status).toBe(200);
    expect(api.body).toBe("svc /api/ping");
    const page = await packagedComputeAnswer("/products/9");
    expect(page.body).toContain("RENDERED /products/9");
    // The API runs in its own process, so the server's environment is
    // untouched.
    const envPort = await packagedComputeAnswer("/env-port");
    expect(envPort.body).toBe(String(envPort.port));
  }, 180_000);

  it("isolates the composed API's process from the page entry's module graph", async () => {
    // Both halves import one settings module that captures PORT and HOST at
    // load, and the API binds synchronously from it. In one process, the page
    // entry's import would freeze the launcher's values before the API could
    // see its internal ones.
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "shared-api.mjs", "routes": ["/api"] } } }',
    );
    write(
      "settings.mjs",
      'export const settings = { name: "Shop", port: Number(process.env.PORT), host: process.env.HOST };\n',
    );
    write(
      "shared-api.mjs",
      `import { createServer } from "node:http";
import { settings } from "./settings.mjs";
createServer((req, res) => { res.end("API " + req.url); }).listen(settings.port, settings.host);
`,
    );
    write(
      "src-server/shared-handler.mjs",
      `import { settings } from "../settings.mjs";
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/page-port") return new Response(String(settings.port));
    return new Response("PAGE " + settings.name + " " + url.pathname);
  },
};
`,
    );
    await build(clientConfig());
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        build: {
          ssr: "src-server/shared-handler.mjs",
          outDir: "dist/server",
          rollupOptions: { output: { entryFileNames: "handler.mjs" } },
        },
      }),
    );

    const api = await packagedComputeAnswer("/api/cart");
    expect(api.status).toBe(200);
    expect(api.body).toBe("API /api/cart");
    const page = await packagedComputeAnswer("/catalog");
    expect(page.status).toBe(200);
    expect(page.body).toBe("PAGE Shop /catalog");
    // The page's copy of the settings captured the launcher's own PORT.
    const pagePort = await packagedComputeAnswer("/page-port");
    expect(pagePort.body).toBe(String(pagePort.port));
  }, 180_000);

  it("a reused plugin instance follows a declaration change between builds", async () => {
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "api.mjs", "routes": ["/old"] } } }',
    );
    write("api.mjs", echoServer("OLD"));
    const hosting = amplify({ ssr: true });
    const reusedSsr = () =>
      config({
        plugins: [hosting],
        build: {
          ssr: "src-server/handler.mjs",
          outDir: "dist/server",
          rollupOptions: { output: { entryFileNames: "handler.mjs" } },
        },
      });
    const reusedClient = () =>
      config({ plugins: [hosting], build: { outDir: "dist/client" } });
    await build(reusedClient());
    await build(reusedSsr());
    expect((await packagedComputeAnswer("/old/cart")).body).toBe(
      "OLD /old/cart",
    );

    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "api-new.mjs", "routes": ["/new"] } } }',
    );
    write("api-new.mjs", echoServer("NEW"));
    await build(reusedClient());

    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/new(?:/.*)?$");
    expect(sources.join("\n")).not.toContain("old");
    expect((await packagedComputeAnswer("/new/cart")).body).toBe(
      "NEW /new/cart",
    );
    const retired = await packagedComputeAnswer("/old/cart");
    expect(retired.status).toBe(200);
    expect(retired.body).toContain("RENDERED /old/cart");
  }, 180_000);
});

describe("separate config files per build half", () => {
  const pagesEmitter = {
    name: "emit-pages-logo",
    generateBundle() {
      if (
        (this as { environment?: { name?: string } }).environment?.name !==
        "pages"
      ) {
        return;
      }
      (this as unknown as { emitFile(file: object): void }).emitFile({
        type: "asset",
        fileName: "media/pages-logo.svg",
        source: "<svg>pages</svg>",
      });
    },
  };
  const pagesLogo = () =>
    path.join(root, ".amplify", "static", "media", "pages-logo.svg");
  const buildPagesEnvironment = async () => {
    const builder = await createBuilder({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.pages.mjs"),
      plugins: [amplify(), pagesEmitter],
      builder: { sharedPlugins: true },
    });
    await builder.build(builder.environments.pages);
  };
  const buildClientHalf = () =>
    build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.client.mjs"),
      plugins: [amplify()],
    });

  it("keeps an environment recorded by another config file until that file is gone", async () => {
    write("src-server/pages.mjs", SERVER_SOURCE);
    write(
      "vite.pages.mjs",
      `import { fileURLToPath } from "node:url";
const entry = fileURLToPath(new URL("./src-server/pages.mjs", import.meta.url));
export default {
  environments: {
    pages: {
      consumer: "server",
      build: {
        ssr: true,
        emitAssets: true,
        outDir: "dist/pages",
        rollupOptions: { input: { pages: entry }, output: { entryFileNames: "[name].mjs" } },
      },
    },
  },
};
`,
    );
    write(
      "vite.client.mjs",
      'export default { build: { outDir: "dist/client" } };\n',
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/pages/pages.mjs", "routes": ["/api"] } } }',
    );

    await buildPagesEnvironment();
    await buildClientHalf();
    // The client config does not declare "pages". Another config file owns
    // it, so its emitted asset must stay deployed.
    expect(fs.existsSync(pagesLogo())).toBe(true);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("pages-logo"),
      ),
    ).toBe(true);

    // The recording config file is deleted: nothing can ever rebuild the
    // environment, so the next build retires its records.
    fs.rmSync(path.join(root, "vite.pages.mjs"));
    await buildClientHalf();
    expect(fs.existsSync(pagesLogo())).toBe(false);
  }, 180_000);

  it("keeps a mode-selected environment across the other mode's builds", async () => {
    const catalogEmitter = {
      name: "emit-catalog-logo",
      generateBundle() {
        if (
          (this as { environment?: { name?: string } }).environment?.name !==
          "catalog"
        ) {
          return;
        }
        (this as unknown as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "media/catalog-logo.svg",
          source: "<svg>catalog</svg>",
        });
      },
    };
    write("src-server/catalog.mjs", SERVER_SOURCE);
    // One config file whose environments depend on --mode: the catalog mode
    // declares the server environment, the shop mode is the plain frontend.
    write(
      "vite.shared.mjs",
      `import { fileURLToPath } from "node:url";
const entry = fileURLToPath(new URL("./src-server/catalog.mjs", import.meta.url));
export default ({ mode }) =>
  mode === "catalog"
    ? {
        environments: {
          catalog: {
            consumer: "server",
            build: {
              ssr: true,
              emitAssets: true,
              outDir: "dist/catalog",
              rollupOptions: { input: { catalog: entry }, output: { entryFileNames: "[name].mjs" } },
            },
          },
        },
      }
    : { build: { outDir: "dist/client" } };
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/catalog/catalog.mjs", "routes": ["/api"] } } }',
    );

    const builder = await createBuilder({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.shared.mjs"),
      mode: "catalog",
      plugins: [amplify(), catalogEmitter],
      builder: { sharedPlugins: true },
    });
    await builder.build(builder.environments.catalog);
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.shared.mjs"),
      mode: "shop",
      plugins: [amplify()],
    });

    const logo = path.join(
      root,
      ".amplify",
      "static",
      "media",
      "catalog-logo.svg",
    );
    expect(fs.existsSync(logo)).toBe(true);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("catalog-logo"),
      ),
    ).toBe(true);
  }, 180_000);

  it("keeps every independent default-ssr producer's assets", async () => {
    const svgEmitter = (fileName: string) => ({
      name: `emit-${fileName}`,
      generateBundle() {
        (this as unknown as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: `media/${fileName}`,
          source: `<svg>${fileName}</svg>`,
        });
      },
    });
    write("src-server/catalog.mjs", "export const render = () => 'catalog';\n");
    write("src-server/detail.mjs", "export const render = () => 'detail';\n");
    write("vite.shared-ssr.mjs", "export default {};\n");

    // Two separate `vite build --ssr` producers share the config file, the
    // default mode and the environment name "ssr". Only the entry and the
    // output directory differ, as in an npm script that chains three
    // `vite build` commands.
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.shared-ssr.mjs"),
      plugins: [amplify(), svgEmitter("cover.svg")],
      build: { ssr: "src-server/catalog.mjs", outDir: "dist/catalog" },
    });
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.shared-ssr.mjs"),
      plugins: [amplify(), svgEmitter("detail.svg")],
      build: { ssr: "src-server/detail.mjs", outDir: "dist/detail" },
    });
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.shared-ssr.mjs"),
      plugins: [amplify()],
      build: { outDir: "dist/client" },
    });

    for (const file of ["cover.svg", "detail.svg"]) {
      expect(
        fs.existsSync(path.join(root, ".amplify", "static", "media", file)),
      ).toBe(true);
      expect(
        readManifest().routes.some((route: { source: string }) =>
          route.source.includes(file.replace(".svg", "")),
        ),
      ).toBe(true);
    }
  }, 180_000);
});

describe("release modes in one workspace", () => {
  const modeEmitter = (mode: string) => ({
    name: `emit-${mode}`,
    generateBundle() {
      const emit = (this as unknown as { emitFile(file: object): void })
        .emitFile;
      emit.call(this, {
        type: "asset",
        fileName: "media/brand.svg",
        source: `<svg>${mode}</svg>`,
      });
      if (mode === "staging") {
        emit.call(this, {
          type: "asset",
          fileName: "media/note.txt",
          source: "staging preview note",
        });
      }
    },
  });
  const HANDLER = `export default {
  async fetch() {
    return new Response(JSON.stringify({ mode: import.meta.env.MODE }), {
      headers: { "content-type": "application/json" },
    });
  },
};
`;
  const serverBuild = (mode: string) =>
    build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.modes.mjs"),
      mode,
      plugins: [amplify({ ssr: true }), modeEmitter(mode)],
      build: {
        ssr: "src-server/handler.mjs",
        outDir: `dist/${mode}/server`,
        rollupOptions: { output: { entryFileNames: "handler.mjs" } },
      },
    });
  const clientBuild = (mode: string) =>
    build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.modes.mjs"),
      mode,
      plugins: [amplify({ ssr: true })],
      build: { outDir: `dist/${mode}/client` },
    });
  const brand = () =>
    path.join(root, ".amplify", "static", "media", "brand.svg");
  const note = () => path.join(root, ".amplify", "static", "media", "note.txt");

  beforeEach(() => {
    write("amplify.jsonc", "{}\n");
    write("vite.modes.mjs", "export default {};\n");
    write("src-server/handler.mjs", HANDLER);
  });

  it("a warm production rebuild (server then client) ships no staging bytes", async () => {
    await serverBuild("staging");
    await clientBuild("staging");
    expect(fs.readFileSync(brand(), "utf8")).toBe("<svg>staging</svg>");
    expect(fs.existsSync(note())).toBe(true);

    await serverBuild("production");
    await clientBuild("production");
    expect(fs.readFileSync(brand(), "utf8")).toBe("<svg>production</svg>");
    expect(fs.existsSync(note())).toBe(false);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("note"),
      ),
    ).toBe(false);
    const page = await packagedComputeAnswer("/");
    expect(JSON.parse(page.body)).toEqual({ mode: "production" });
  }, 180_000);

  it("a warm production rebuild (client then server) ships no staging bytes", async () => {
    await serverBuild("staging");
    await clientBuild("staging");

    await clientBuild("production");
    await serverBuild("production");
    expect(fs.readFileSync(brand(), "utf8")).toBe("<svg>production</svg>");
    expect(fs.existsSync(note())).toBe(false);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("note"),
      ),
    ).toBe(false);
  }, 180_000);
});

describe("producer identity follows the build's inputs", () => {
  const svgEmitter = (fileName: string, content: string) => ({
    name: `emit-${fileName}`,
    generateBundle() {
      (this as unknown as { emitFile(file: object): void }).emitFile({
        type: "asset",
        fileName: `media/${fileName}`,
        source: content,
      });
    },
  });
  const deployedSvg = (file: string) =>
    path.join(root, ".amplify", "static", "media", file);

  it("a renderer moved to another output directory ships its current bytes", async () => {
    write("src-server/renderer.mjs", "export const render = () => 'r';\n");
    write("vite.move.mjs", "export default {};\n");
    const ssrBuild = (outDir: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.move.mjs"),
        plugins: [amplify(), svgEmitter("badge.svg", bytes)],
        build: { ssr: "src-server/renderer.mjs", outDir },
      });
    const clientBuild = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.move.mjs"),
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });

    await ssrBuild("dist/server", "<svg>old</svg>");
    await clientBuild();
    expect(fs.readFileSync(deployedSvg("badge.svg"), "utf8")).toBe(
      "<svg>old</svg>",
    );

    // The renderer moves to a new output directory. The old output stays on
    // disk with the old bytes, as a real move leaves it. The new build of the
    // same entry supersedes the old record.
    await ssrBuild("build/renderer", "<svg>new</svg>");
    await clientBuild();
    expect(fs.readFileSync(deployedSvg("badge.svg"), "utf8")).toBe(
      "<svg>new</svg>",
    );
    const page = await packagedComputeAnswer("/api");
    expect(page.status).toBe(200);
  }, 180_000);

  it("keeps per-input producers apart across distinct modes and directories", async () => {
    write("src-server/cover.mjs", "export const render = () => 'cover';\n");
    write("src-server/detail.mjs", "export const render = () => 'detail';\n");
    write("vite.inputs.mjs", "export default {};\n");
    const input = (name: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.inputs.mjs"),
        mode: name,
        plugins: [amplify(), svgEmitter(`${name}.svg`, `<svg>${name}</svg>`)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    await input("cover");
    await input("detail");
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.inputs.mjs"),
      plugins: [amplify()],
      build: { outDir: "dist/client" },
    });
    for (const file of ["cover.svg", "detail.svg"]) {
      expect(fs.existsSync(deployedSvg(file))).toBe(true);
      expect(
        readManifest().routes.some((route: { source: string }) =>
          route.source.includes(file.replace(".svg", "")),
        ),
      ).toBe(true);
    }
  }, 180_000);

  it("keeps per-input producers apart when only the bundler output.dir differs", async () => {
    write("src-server/small.mjs", "export const render = () => 'small';\n");
    write("src-server/large.mjs", "export const render = () => 'large';\n");
    write("vite.outputs.mjs", "export default {};\n");
    const input = (name: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.outputs.mjs"),
        plugins: [amplify(), svgEmitter(`${name}.svg`, `<svg>${name}</svg>`)],
        build: {
          ssr: `src-server/${name}.mjs`,
          outDir: "dist/server",
          rollupOptions: {
            output: { dir: path.join(root, `dist/out-${name}`) },
          },
        },
      });
    await input("small");
    await input("large");
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.outputs.mjs"),
      plugins: [amplify()],
      build: { outDir: "dist/client" },
    });
    for (const file of ["small.svg", "large.svg"]) {
      expect(fs.existsSync(deployedSvg(file))).toBe(true);
    }
  }, 180_000);

  const clashInput = (name: string) =>
    build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.clash.mjs"),
      plugins: [amplify(), svgEmitter("shared.svg", `<svg>${name}</svg>`)],
      build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
    });
  const clashClient = () =>
    build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.clash.mjs"),
      plugins: [amplify()],
      build: { outDir: "dist/client" },
    });
  const writeClashSources = () => {
    write("src-server/first.mjs", "export const render = () => 'first';\n");
    write("src-server/second.mjs", "export const render = () => 'second';\n");
    write("vite.clash.mjs", "export default {};\n");
  };

  it("completes a withheld two-renderer deployment only when their shared URL agrees", async () => {
    // Cold order: the client builds first (manifest pending, nothing
    // deployed), then two renderers emit different bytes at one URL. The
    // build that would complete the deployment is the merge point and must
    // fail. With agreeing bytes, the same order completes and deploys both
    // inventories.
    writeClashSources();
    write(
      "server.mjs",
      `import * as http from "node:http";
import { render as a } from "./dist/first/first.mjs";
import { render as b } from "./dist/second/second.mjs";
const server = http.createServer((req, res) => res.end(a() + b()));
server.listen(process.env.PORT, process.env.HOST);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: {
          ssr: `src-server/${name}.mjs`,
          outDir: `dist/${name}`,
          rollupOptions: { output: { entryFileNames: `${name}.mjs` } },
        },
      });
    await clashClient();
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    await input("first", "<svg>alpha</svg>");
    await expect(input("second", "<svg>beta</svg>")).rejects.toThrow(
      /different bytes/,
    );
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);

    // Agreeing bytes: the completion succeeds and deploys the shared file.
    await input("second", "<svg>alpha</svg>");
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      ),
    ).toBe("<svg>alpha</svg>");
  }, 240_000);

  it("deploys every withheld producer's assets when the completion arrives", async () => {
    // Distinct per-renderer assets, client first: the completing refresh
    // reconciles the whole inventory, not only its own outputs.
    writeClashSources();
    write(
      "server.mjs",
      `import * as http from "node:http";
import { render as a } from "./dist/first/first.mjs";
import { render as b } from "./dist/second/second.mjs";
const server = http.createServer((req, res) => res.end(a() + b()));
server.listen(process.env.PORT, process.env.HOST);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    const input = (name: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter(`${name}.svg`, `<svg>${name}</svg>`)],
        build: {
          ssr: `src-server/${name}.mjs`,
          outDir: `dist/${name}`,
          rollupOptions: { output: { entryFileNames: `${name}.mjs` } },
        },
      });
    await clashClient();
    await input("first");
    await input("second");
    for (const name of ["first", "second"]) {
      expect(
        fs.readFileSync(
          path.join(root, ".amplify", "static", "media", `${name}.svg`),
          "utf8",
        ),
      ).toBe(`<svg>${name}</svg>`);
      expect(
        readManifest().routes.some((route: { source: string }) =>
          route.source.includes(`${name}\\.svg`),
        ),
      ).toBe(true);
    }
  }, 240_000);

  it("lets co-owners move a shared URL to the same new bytes, in either order", async () => {
    writeClashSources();
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    const shared = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      );
    // Release one: both producers agree.
    await clashClient();
    await input("first", "<svg>one</svg>");
    await input("second", "<svg>one</svg>");
    expect(shared()).toBe("<svg>one</svg>");

    // Release two, client first: both inputs move together.
    await clashClient();
    await input("first", "<svg>two</svg>");
    await input("second", "<svg>two</svg>");
    expect(shared()).toBe("<svg>two</svg>");

    // Release three, servers first.
    await input("first", "<svg>three</svg>");
    await input("second", "<svg>three</svg>");
    await clashClient();
    expect(shared()).toBe("<svg>three</svg>");
  }, 240_000);

  it("freezes a URL whose co-owners moved to different values, in either order", async () => {
    writeClashSources();
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    const shared = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      );
    // Release one agrees.
    await clashClient();
    await input("first", "<svg>one</svg>");
    await input("second", "<svg>one</svg>");

    // Release two diverges. A divergence is indistinguishable from a source
    // edit in the middle of a move, so neither proposal serves and nothing
    // fails. The URL freezes at its last published bytes, with a warning,
    // until the producers agree.
    await clashClient();
    await input("first", "<svg>alpha</svg>");
    expect(shared()).toBe("<svg>alpha</svg>");
    await input("second", "<svg>beta</svg>");
    expect(shared()).toBe("<svg>alpha</svg>");
    await clashClient();
    expect(shared()).toBe("<svg>alpha</svg>");

    // Agreeing again releases the freeze.
    await input("second", "<svg>alpha</svg>");
    expect(shared()).toBe("<svg>alpha</svg>");
    await input("first", "<svg>gamma</svg>");
    await input("second", "<svg>gamma</svg>");
    expect(shared()).toBe("<svg>gamma</svg>");
  }, 300_000);

  it("keeps the last artifact when the client static copy itself fails", async () => {
    // A branding plugin links a client asset to a file its upstream build
    // removed, so the next build fails with ENOENT during the static copy.
    // The failure must not consume the previous manifest, compute or bytes,
    // and no staging directory may be left behind.
    write("src-server/renderer.mjs", "export const render = () => 'r';\n");
    write("vite.stage.mjs", "export default {};\n");
    write("art/logo.svg", "<svg>logo-one</svg>");
    const linker = {
      name: "brand-linker",
      writeBundle() {
        fs.mkdirSync(path.join(root, "dist", "client", "media"), {
          recursive: true,
        });
        fs.symlinkSync(
          path.join(root, "art", "logo.svg"),
          path.join(root, "dist", "client", "media", "logo.svg"),
        );
      },
    };
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.stage.mjs"),
        plugins: [amplify(), linker],
        build: { outDir: "dist/client" },
      });
    const ssr = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.stage.mjs"),
        plugins: [amplify()],
        build: { ssr: "src-server/renderer.mjs", outDir: "dist/server" },
      });
    await ssr();
    await client();
    const manifestPath = path.join(
      root,
      ".amplify",
      "deployment-manifest.json",
    );
    const logoPath = path.join(root, ".amplify", "static", "media", "logo.svg");
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.readFileSync(logoPath, "utf8")).toBe("<svg>logo-one</svg>");
    const manifestBytes = fs.readFileSync(manifestPath, "utf8");
    const computeEntry = path.join(
      root,
      ".amplify",
      "compute",
      "api",
      "index.js",
    );
    expect(fs.existsSync(computeEntry)).toBe(true);

    // The upstream build removes the linked file: the dereferencing copy
    // fails, and the artifact survives byte-identical.
    fs.rmSync(path.join(root, "art", "logo.svg"));
    await expect(client()).rejects.toThrow();
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBytes);
    expect(fs.readFileSync(logoPath, "utf8")).toBe("<svg>logo-one</svg>");
    expect(fs.existsSync(computeEntry)).toBe(true);
    expect(stagingLeftovers()).toEqual([]);

    // Restoring the file releases the next revision, with no leftovers.
    write("art/logo.svg", "<svg>logo-two</svg>");
    await client();
    expect(fs.readFileSync(logoPath, "utf8")).toBe("<svg>logo-two</svg>");
    expect(stagingLeftovers()).toEqual([]);
  }, 180_000);

  it("replaces a file with a directory of the same name across releases, and back", async () => {
    // An assetFileNames callback emits extensionless `catalog` in one release
    // and `catalog/cover.svg` in the next. Both transitions must succeed on
    // retained deployment state as they do on a clean one: file to directory
    // must not fail with EEXIST, and directory to file must not leave an
    // empty directory that serves 404.
    write("src-server/renderer.mjs", "export const render = () => 'r';\n");
    write("vite.layout.mjs", "export default {};\n");
    const emitAt = (fileName: string, bytes: string) => ({
      name: "layout-emitter",
      generateBundle(this: unknown) {
        (this as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName,
          source: bytes,
        });
      },
    });
    const ssr = (fileName: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.layout.mjs"),
        plugins: [amplify(), emitAt(fileName, bytes)],
        build: { ssr: "src-server/renderer.mjs", outDir: "dist/server" },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.layout.mjs"),
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });
    const at = (...parts: string[]) =>
      path.join(root, ".amplify", "static", ...parts);

    await ssr("catalog", "<svg>one</svg>");
    await client();
    expect(fs.readFileSync(at("catalog"), "utf8")).toBe("<svg>one</svg>");

    // file → directory, SSR-only refresh.
    await ssr("catalog/cover.svg", "<svg>two</svg>");
    expect(fs.readFileSync(at("catalog", "cover.svg"), "utf8")).toBe(
      "<svg>two</svg>",
    );
    expect(fs.statSync(at("catalog")).isDirectory()).toBe(true);

    // directory → file, SSR-only refresh: the empty directory must be gone.
    await ssr("catalog", "<svg>three</svg>");
    expect(fs.readFileSync(at("catalog"), "utf8")).toBe("<svg>three</svg>");
    expect(fs.statSync(at("catalog")).isFile()).toBe(true);

    // file → directory again with a client build in between.
    await client();
    await ssr("catalog/cover.svg", "<svg>four</svg>");
    expect(fs.readFileSync(at("catalog", "cover.svg"), "utf8")).toBe(
      "<svg>four</svg>",
    );
  }, 240_000);

  it("keys shared URLs by each producer's own base", async () => {
    // With split bases, a renderer under /render/ and a client under /shop/
    // serve disjoint URLs in either build order. Two locale renderers with
    // the same file name under /en/ and /fr/ never conflict. Moving a
    // renderer to a new base retires the old URL.
    write("src-server/first.mjs", "export const render = () => 'first';\n");
    write("src-server/second.mjs", "export const render = () => 'second';\n");
    write("index.html", "<html><body>shop</body></html>");
    write("vite.bases.mjs", "export default {};\n");
    const ssr = (entry: string, base: string, svg: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.bases.mjs"),
        base,
        plugins: [amplify(), svgEmitter(svg, bytes)],
        build: { ssr: `src-server/${entry}.mjs`, outDir: `dist/${entry}` },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.bases.mjs"),
        base: "/shop/",
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });
    const at = (...parts: string[]) =>
      path.join(root, ".amplify", "static", ...parts);

    // Server first, then client: the renderer's URL keeps its own base.
    await ssr("first", "/render/", "logo.svg", "<svg>logo</svg>");
    await client();
    expect(fs.readFileSync(at("render", "media", "logo.svg"), "utf8")).toBe(
      "<svg>logo</svg>",
    );
    expect(fs.existsSync(at("shop", "media", "logo.svg"))).toBe(false);
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/render/media/logo\\.svg$",
      ),
    ).toBe(true);

    // Two locale renderers, same name, different bytes: no conflict, both
    // serve under their own base.
    await ssr("first", "/en/", "shared.svg", "<svg>english</svg>");
    await ssr("second", "/fr/", "shared.svg", "<svg>french</svg>");
    await client();
    expect(fs.readFileSync(at("en", "media", "shared.svg"), "utf8")).toBe(
      "<svg>english</svg>",
    );
    expect(fs.readFileSync(at("fr", "media", "shared.svg"), "utf8")).toBe(
      "<svg>french</svg>",
    );

    // Moving a producer to a new base retires the old URL.
    await ssr("first", "/winter/", "shared.svg", "<svg>english</svg>");
    expect(fs.existsSync(at("en", "media", "shared.svg"))).toBe(false);
    expect(fs.readFileSync(at("winter", "media", "shared.svg"), "utf8")).toBe(
      "<svg>english</svg>",
    );
  }, 300_000);

  it("keeps the last complete artifact when an SSR refresh cannot package", async () => {
    // The refresh assembles its contribution before it touches the live
    // artifact, and mutates nothing on failure. Copying static bytes and
    // repackaging compute in place would let a server syntax error leave the
    // old manifest pointing at deleted compute, which serves 502.
    write("src-server/renderer.mjs", "export const render = () => 'r';\n");
    write("vite.refresh.mjs", "export default {};\n");
    write(
      "server.mjs",
      "import { render } from './dist/server/renderer.mjs';\nimport http from 'node:http';\nhttp.createServer((q, r) => r.end(render())).listen(process.env.PORT);\n",
    );
    const ssr = (bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.refresh.mjs"),
        plugins: [amplify(), svgEmitter("badge.svg", bytes)],
        build: { ssr: "src-server/renderer.mjs", outDir: "dist/server" },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.refresh.mjs"),
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });
    await ssr("<svg>one</svg>");
    await client();
    const manifestPath = path.join(
      root,
      ".amplify",
      "deployment-manifest.json",
    );
    const computeEntry = path.join(
      root,
      ".amplify",
      "compute",
      "api",
      "index.js",
    );
    const badge = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "badge.svg"),
        "utf8",
      );
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.existsSync(computeEntry)).toBe(true);
    expect(badge()).toBe("<svg>one</svg>");
    const manifestBytes = fs.readFileSync(manifestPath, "utf8");

    // Revision two: new badge bytes, broken API source, SSR command first.
    write("server.mjs", "import http from 'node:http';\nconst = broken;\n");
    await expect(ssr("<svg>two</svg>")).rejects.toThrow();
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBytes);
    expect(fs.existsSync(computeEntry)).toBe(true);
    expect(badge()).toBe("<svg>one</svg>");
    expect(
      fs
        .readdirSync(root)
        .filter((name) => name.startsWith(".amplify-contribute-")),
    ).toEqual([]);

    // Correcting the source releases revision two.
    write(
      "server.mjs",
      "import { render } from './dist/server/renderer.mjs';\nimport http from 'node:http';\nhttp.createServer((q, r) => r.end(render())).listen(process.env.PORT);\n",
    );
    await ssr("<svg>two</svg>");
    expect(badge()).toBe("<svg>two</svg>");
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.existsSync(computeEntry)).toBe(true);
  }, 180_000);

  it("retires a renderer renamed inside a copied workspace's sibling package", async () => {
    // The sibling moves with the copied workspace, so its old entry still
    // exists at the recorded old root. The entry's directory also exists at
    // the current-relative location, so the package traveled and the missing
    // entry means deleted, not relocated.
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "adapter-vite-ws-"),
    );
    try {
      const appRoot = path.join(workspace, "apps", "store");
      const sibling = path.join(workspace, "packages", "catalogue");
      const writeAt = (base: string, file: string, content: string) => {
        const absolute = path.join(base, file);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, content);
      };
      writeAt(appRoot, "index.html", "<html><body>store</body></html>");
      writeAt(appRoot, "vite.ws.mjs", "export default {};");
      writeAt(
        appRoot,
        "amplify.jsonc",
        '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
      );
      writeAt(
        appRoot,
        "server.mjs",
        'import * as http from "node:http";\nhttp.createServer((req, res) => res.end("ok")).listen(process.env.PORT, process.env.HOST);\n',
      );
      writeAt(sibling, "entry.mjs", "export const render = () => 'one';\n");
      const ssrAt = (dir: string, entry: string, svg: string, bytes: string) =>
        build({
          root: dir,
          logLevel: "error",
          configFile: path.join(dir, "vite.ws.mjs"),
          plugins: [amplify(), svgEmitter(svg, bytes)],
          build: {
            ssr: true,
            outDir: "dist/server",
            rollupOptions: {
              input: path.join(dir, "..", "..", "packages", "catalogue", entry),
              output: { entryFileNames: "renderer.js" },
            },
          },
        });
      const clientAt = (dir: string) =>
        build({
          root: dir,
          logLevel: "error",
          configFile: path.join(dir, "vite.ws.mjs"),
          plugins: [amplify()],
          build: { outDir: "dist/client" },
        });
      await ssrAt(appRoot, "entry.mjs", "retired.svg", "<svg>retired</svg>");
      await clientAt(appRoot);
      expect(
        fs.existsSync(path.join(appRoot, ".amplify/static/media/retired.svg")),
      ).toBe(true);

      const copied = fs.mkdtempSync(
        path.join(os.tmpdir(), "adapter-vite-wsc-"),
      );
      fs.rmSync(copied, { recursive: true, force: true });
      fs.cpSync(workspace, copied, { recursive: true });
      const copyApp = path.join(copied, "apps", "store");
      fs.rmSync(path.join(copied, "packages", "catalogue", "entry.mjs"));
      fs.writeFileSync(
        path.join(copied, "packages", "catalogue", "entry2.mjs"),
        "export const render = () => 'two';\n",
      );
      await clientAt(copyApp);
      await ssrAt(copyApp, "entry2.mjs", "current.svg", "<svg>current</svg>");
      expect(
        fs.existsSync(path.join(copyApp, ".amplify/static/media/current.svg")),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(copyApp, ".amplify/static/media/retired.svg")),
      ).toBe(false);
      // The original workspace keeps its own deployment.
      expect(
        fs.existsSync(path.join(appRoot, ".amplify/static/media/retired.svg")),
      ).toBe(true);
      fs.rmSync(copied, { recursive: true, force: true });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }, 240_000);

  it("owns client output a plugin links into place, in both cold orders", async () => {
    // A branding plugin symlinks the chosen asset directory (or file) into
    // the client outDir. The copy dereferences links, so the shipped tree has
    // real files. The inventory must see the same materialized tree, or a
    // renderer-side dispute on the linked URL fails the build.
    writeClashSources();
    write("art/shared.svg", "<svg>client</svg>");
    const linker = (kind: "dir" | "file") => ({
      name: "brand-linker",
      writeBundle() {
        const outDir = path.join(root, "dist", "client");
        if (kind === "dir") {
          fs.symlinkSync(path.join(root, "art"), path.join(outDir, "media"));
        } else {
          fs.mkdirSync(path.join(outDir, "media"), { recursive: true });
          fs.symlinkSync(
            path.join(root, "art", "shared.svg"),
            path.join(outDir, "media", "shared.svg"),
          );
        }
      },
    });
    const client = (kind: "dir" | "file") =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), linker(kind)],
        build: { outDir: "dist/client" },
      });
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    const deployed = path.join(
      root,
      ".amplify",
      "static",
      "media",
      "shared.svg",
    );
    for (const kind of ["dir", "file"] as const) {
      // Client first, then the disagreeing renderers.
      fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
      for (const stale of ["client", "first", "second"]) {
        fs.rmSync(path.join(root, "dist", stale), {
          recursive: true,
          force: true,
        });
      }
      await client(kind);
      await input("first", "<svg>alpha</svg>");
      await input("second", "<svg>beta</svg>");
      expect(fs.readFileSync(deployed, "utf8")).toBe("<svg>client</svg>");
      expect(fs.lstatSync(deployed).isSymbolicLink()).toBe(false);

      // Servers first, client last judging the merge.
      fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
      for (const stale of ["client", "first", "second"]) {
        fs.rmSync(path.join(root, "dist", stale), {
          recursive: true,
          force: true,
        });
      }
      await input("first", "<svg>alpha</svg>");
      await input("second", "<svg>beta</svg>");
      await client(kind);
      expect(fs.readFileSync(deployed, "utf8")).toBe("<svg>client</svg>");
    }
  }, 300_000);

  it("lets a clean first build serve a client-owned URL whose renderers disagree", async () => {
    // A clean CI build runs the client first, then two renderers that emit
    // different bytes at a URL the client ships from public/. A conflict the
    // renderers never agreed on must consult client ownership before it
    // fails the build. On a client-owned URL the server dispute is moot,
    // cold or warm, in either order.
    writeClashSources();
    write("public/media/shared.svg", "<svg>client</svg>");
    const deployed = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      );
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });

    // Client first, as in a clean CI build.
    await clashClient();
    await input("first", "<svg>alpha</svg>");
    await input("second", "<svg>beta</svg>");
    expect(deployed()).toBe("<svg>client</svg>");
    expect(deployedByEnvironment("ssr")).not.toContain("media/shared.svg");

    // Cold again, servers first: the client emit is the judging build.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    for (const name of ["first", "second"]) {
      fs.rmSync(path.join(root, "dist", name), {
        recursive: true,
        force: true,
      });
    }
    await input("first", "<svg>alpha</svg>");
    await input("second", "<svg>beta</svg>");
    await clashClient();
    expect(deployed()).toBe("<svg>client</svg>");

    // Without the client file the same disagreement stays a hard failure.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    fs.rmSync(path.join(root, "public", "media", "shared.svg"));
    await clashClient();
    await input("first", "<svg>alpha</svg>");
    await expect(input("second", "<svg>beta</svg>")).rejects.toThrow(
      /different bytes/,
    );
  }, 300_000);

  it("retires a deleted renderer in a copied checkout while the original stays on disk", async () => {
    // Release two is prepared in a copy of the checkout, and the original
    // stays. The deleted renderer's entry still exists at the recorded old
    // root (the copy source), but an in-project spelling means this
    // checkout's own file. Gone here is deleted here, so the retired asset
    // must leave the copy's deployment.
    write("src-server/old.mjs", "export const render = () => 'old';\n");
    write("vite.copy.mjs", "export default {};\n");
    const at = (dir: string) => ({
      ssr: (entry: string, svg: string, bytes: string) =>
        build({
          root: dir,
          logLevel: "error",
          configFile: path.join(dir, "vite.copy.mjs"),
          plugins: [amplify(), svgEmitter(svg, bytes)],
          build: { ssr: `src-server/${entry}.mjs`, outDir: "dist/server" },
        }),
      client: () =>
        build({
          root: dir,
          logLevel: "error",
          configFile: path.join(dir, "vite.copy.mjs"),
          plugins: [amplify()],
          build: { outDir: "dist/client" },
        }),
    });
    await at(root).ssr("old", "retired.svg", "<svg>retired</svg>");
    await at(root).client();
    expect(
      fs.existsSync(path.join(root, ".amplify/static/media/retired.svg")),
    ).toBe(true);

    const copy = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-copy-"));
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(root, copy, { recursive: true });
    fs.rmSync(path.join(copy, "src-server", "old.mjs"));
    fs.writeFileSync(
      path.join(copy, "src-server", "new.mjs"),
      "export const render = () => 'new';\n",
    );
    await at(copy).client();
    await at(copy).ssr("new", "current.svg", "<svg>current</svg>");
    expect(
      fs.existsSync(path.join(copy, ".amplify/static/media/current.svg")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(copy, ".amplify/static/media/retired.svg")),
    ).toBe(false);
    // The original checkout's own deployment is untouched.
    expect(
      fs.existsSync(path.join(root, ".amplify/static/media/retired.svg")),
    ).toBe(true);
    fs.rmSync(copy, { recursive: true, force: true });
  }, 180_000);

  it("keeps a client-emitted URL the client's through renderer disputes, in either order", async () => {
    // Renderers also emit a URL the public dir owns. The documented client
    // precedence must survive a renderer-side hold. A hold that took
    // ownership of the deployed copy would let the next refresh overwrite the
    // client's fresh bytes once the renderers agree (when "first" builds
    // before "second").
    writeClashSources();
    const deployed = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "palette.json"),
        "utf8",
      );
    const client = (bytes: string) => {
      write("public/media/palette.json", bytes);
      return clashClient();
    };
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("palette.json", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    for (const order of [
      ["first", "second"],
      ["second", "first"],
    ]) {
      // Baseline: the renderers agree with each other, and the client's copy
      // serves.
      await input("first", '{"theme":"renderer-one"}');
      await input("second", '{"theme":"renderer-one"}');
      await client('{"theme":"client-one"}');
      expect(deployed()).toBe('{"theme":"client-one"}');

      // One renderer refreshes alone with changed bytes (a current mover).
      await input("second", '{"theme":"renderer-mid"}');
      expect(deployed()).toBe('{"theme":"client-one"}');

      // The next full release, client first then both renderers: whatever
      // the renderer-side dispute decides mid-way, the URL is the client's.
      await client('{"theme":"client-two"}');
      expect(deployed()).toBe('{"theme":"client-two"}');
      await input(order[0], '{"theme":"renderer-two"}');
      expect(deployed()).toBe('{"theme":"client-two"}');
      await input(order[1], '{"theme":"renderer-two"}');
      expect(deployed()).toBe('{"theme":"client-two"}');

      // Ownership never leaks to a producer: nothing may retire or replace
      // the client's file later.
      expect(deployedByEnvironment("ssr")).not.toContain("media/palette.json");
    }
  }, 300_000);

  it("heals a poisoned ownership record instead of overwriting the client's file", async () => {
    // A state file can list the client's URL among a producer's deployed
    // files. The recorded client inventory outranks that bookkeeping: the
    // refresh must neither overwrite nor retire the file, and the stale
    // ownership drains.
    writeClashSources();
    const paletteDeployed = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "palette.json"),
        "utf8",
      );
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("palette.json", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    await input("first", '{"theme":"renderer-one"}');
    write("public/media/palette.json", '{"theme":"client-one"}');
    await clashClient();
    expect(paletteDeployed()).toBe('{"theme":"client-one"}');

    const statePath = path.join(root, ".amplify", "server-assets.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    for (const producer of Object.values(
      state.producers as Record<string, { deployed: string[] }>,
    )) {
      producer.deployed = [...producer.deployed, "media/palette.json"];
    }
    fs.writeFileSync(statePath, JSON.stringify(state));

    await input("first", '{"theme":"renderer-two"}');
    expect(paletteDeployed()).toBe('{"theme":"client-one"}');
    expect(deployedByEnvironment("ssr")).not.toContain("media/palette.json");
  }, 180_000);

  it("retires a renamed renderer's assets with its deleted entry", async () => {
    // Release one builds shop.mjs importing retired.svg. Release two deletes
    // both and adds catalog.mjs with current.svg. The old URL must leave the
    // deployment in every build order and output directory.
    write("src-server/shop.mjs", "export const render = () => 'shop';\n");
    write("vite.rename.mjs", "export default {};\n");
    const ssr = (entry: string, asset: string, outDir: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.rename.mjs"),
        plugins: [amplify(), svgEmitter(`${asset}.svg`, `<svg>${asset}</svg>`)],
        build: { ssr: `src-server/${entry}.mjs`, outDir },
      });
    const renameClient = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.rename.mjs"),
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });
    await ssr("shop", "retired", "dist/server");
    await renameClient();
    expect(fs.existsSync(deployedSvg("retired.svg"))).toBe(true);

    fs.rmSync(path.join(root, "src-server", "shop.mjs"));
    write("src-server/catalog.mjs", "export const render = () => 'catalog';\n");
    // Client first, into a new renderer directory: both conditions under
    // which the retired asset can stay deployed.
    await renameClient();
    await ssr("catalog", "current", "dist/renderer");
    expect(fs.existsSync(deployedSvg("retired.svg"))).toBe(false);
    expect(fs.existsSync(deployedSvg("current.svg"))).toBe(true);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("retired"),
      ),
    ).toBe(false);
  }, 240_000);

  it("holds a change proposed against a re-confirmed co-owner, in either order", async () => {
    // A proposal against a co-owner that re-confirmed the agreed bytes is
    // indistinguishable from a co-owner about to follow (a rebuild that only
    // changes code re-emits the agreed bytes), so neither bytes may serve at
    // the other's URL. The agreed copy keeps serving, with a warning, until
    // every producer lands on one value.
    writeClashSources();
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    const shared = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      );
    await clashClient();
    await input("first", "<svg>one</svg>");
    await input("second", "<svg>one</svg>");

    // Changed producer last: the keeper re-affirmed the agreed bytes in this
    // release, so the change is held and the deployment keeps the agreed
    // bytes.
    await clashClient();
    await input("first", "<svg>one</svg>");
    await input("second", "<svg>beta</svg>");
    expect(shared()).toBe("<svg>one</svg>");
    // The keeper emitting the same new value releases the hold.
    await input("first", "<svg>beta</svg>");
    expect(shared()).toBe("<svg>beta</svg>");

    // Keeper last: after a re-confirmation, the fresh mover is held the same
    // way, and the keeper landing on the new value releases it.
    await input("first", "<svg>beta</svg>");
    await input("second", "<svg>two</svg>");
    expect(shared()).toBe("<svg>beta</svg>");
    await input("first", "<svg>two</svg>");
    await clashClient();
    expect(shared()).toBe("<svg>two</svg>");
  }, 300_000);

  it("lets co-owners move after an unrelated code-only refresh, whichever builds first", async () => {
    // A heading-only rebuild of A ("first") re-emits the agreed image. When
    // both sources then move, B ("second") building first must not be
    // rejected. The move is held at the agreed bytes until A lands, then
    // flips.
    writeClashSources();
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    const shared = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      );
    await input("first", "<svg>one</svg>");
    await input("second", "<svg>one</svg>");
    await clashClient();
    // Heading-only refresh: image unchanged.
    await input("first", "<svg>one</svg>");

    // Both sources move, and B builds first. Nothing is rejected, nothing
    // mismatched serves, and the release completes.
    await input("second", "<svg>two</svg>");
    expect(shared()).toBe("<svg>one</svg>");
    await input("first", "<svg>two</svg>");
    await clashClient();
    expect(shared()).toBe("<svg>two</svg>");
  }, 300_000);

  it("completes a release after a second source edit mid-move, in either order", async () => {
    // Both renderers emit one physical source file. A partial refresh ships
    // revision one. The source then moves to revision two and a full release
    // runs. Whichever renderer builds first, nothing is rejected and the
    // release lands on revision two.
    writeClashSources();
    write("art/shared-src.txt", "<svg>base</svg>");
    const liveEmitter = {
      name: "emit-shared-live",
      generateBundle(this: unknown) {
        (this as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "media/shared.svg",
          source: fs.readFileSync(path.join(root, "art", "shared-src.txt")),
        });
      },
    };
    const input = (name: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), liveEmitter],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    const shared = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      );
    await input("first");
    await input("second");
    await clashClient();
    expect(shared()).toBe("<svg>base</svg>");

    write("art/shared-src.txt", "<svg>first</svg>");
    await input("second");
    expect(shared()).toBe("<svg>first</svg>");

    write("art/shared-src.txt", "<svg>second</svg>");
    // The renderer that did not take the partial refresh builds first.
    await input("first");
    expect(shared()).toBe("<svg>first</svg>");
    await input("second");
    await clashClient();
    expect(shared()).toBe("<svg>second</svg>");
  }, 300_000);

  it("lets a synchronized move finish with a client build in the middle", async () => {
    writeClashSources();
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    const shared = () =>
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      );
    await clashClient();
    await input("first", "<svg>one</svg>");
    await input("second", "<svg>one</svg>");

    // A → client → B, all moving together. The mid-release client build must
    // not reject the move B has not landed yet.
    await input("first", "<svg>two</svg>");
    await clashClient();
    await input("second", "<svg>two</svg>");
    expect(shared()).toBe("<svg>two</svg>");
  }, 240_000);

  it("recovers after a rejected conflict once the sources agree again", async () => {
    writeClashSources();
    const input = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: { ssr: `src-server/${name}.mjs`, outDir: `dist/${name}` },
      });
    await clashClient();
    await input("first", "<svg>one</svg>");
    await input("second", "<svg>one</svg>");

    // Genuine divergence freezes the URL at its published bytes …
    await input("first", "<svg>alpha</svg>");
    await input("second", "<svg>beta</svg>");
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      ),
    ).toBe("<svg>alpha</svg>");
    // … and the same commands converge once both sources hold one new value.
    await clashClient();
    await input("first", "<svg>gamma</svg>");
    await input("second", "<svg>gamma</svg>");
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      ),
    ).toBe("<svg>gamma</svg>");
  }, 240_000);

  it("keeps a sibling package's renderer live, virtual and real, across moves", async () => {
    // A workspace sibling supplies the renderer, once as a generated absolute
    // id with no backing file and once as a real entry file. Both must
    // survive the client build, and the real one must survive relocating the
    // whole workspace (entries are recorded relative to the project root).
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "adapter-vite-ws-"),
    );
    try {
      const appRoot = path.join(workspace, "apps", "store");
      const pluginPkg = path.join(workspace, "packages", "catalogue-plugin");
      const writeAt = (base: string, file: string, content: string) => {
        const absolute = path.join(base, file);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, content);
      };
      writeAt(appRoot, "index.html", "<html><body>store</body></html>");
      writeAt(
        appRoot,
        "amplify.jsonc",
        '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
      );
      writeAt(
        appRoot,
        "server.mjs",
        'import * as http from "node:http";\nimport { imageUrl } from "./dist/server/catalogue.js";\nhttp.createServer((req, res) => res.end(imageUrl)).listen(process.env.PORT, process.env.HOST);\n',
      );
      writeAt(
        pluginPkg,
        "entry.mjs",
        'export const imageUrl = "/media/cat.svg";\n',
      );
      const provider = (id: string) => ({
        name: "catalogue-provider",
        resolveId(source: string) {
          return source === "virtual:catalogue" ? id : null;
        },
        load(moduleId: string) {
          return moduleId === id && !fs.existsSync(id.split(/[?#]/)[0])
            ? 'export const imageUrl = "/media/cat.svg";'
            : null;
        },
        generateBundle(this: unknown) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "media/cat.svg",
            source: "<svg>cat</svg>",
          });
        },
      });
      const ssr = (root: string, id: string) =>
        build({
          root,
          logLevel: "error",
          configFile: false,
          plugins: [amplify(), provider(id)],
          build: {
            ssr: true,
            outDir: "dist/server",
            rollupOptions: {
              input: "virtual:catalogue",
              output: { entryFileNames: "catalogue.js" },
            },
          },
        });
      const clientAt = (root: string) =>
        build({
          root,
          logLevel: "error",
          configFile: false,
          plugins: [amplify()],
          build: { outDir: "dist/client" },
        });
      const deployed = (root: string) =>
        fs.existsSync(
          path.join(root, ".amplify", "static", "media", "cat.svg"),
        );

      // Generated sibling id with no backing file: server first, then client.
      await ssr(appRoot, path.join(pluginPkg, "generated", "catalogue.mjs"));
      await clientAt(appRoot);
      expect(deployed(appRoot)).toBe(true);

      // Real sibling entry, then relocate the whole workspace and rebuild
      // only the client.
      await ssr(appRoot, path.join(pluginPkg, "entry.mjs"));
      await clientAt(appRoot);
      const moved = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-ws2-"));
      fs.rmSync(moved, { recursive: true, force: true });
      fs.cpSync(workspace, moved, { recursive: true });
      const movedApp = path.join(moved, "apps", "store");
      await clientAt(movedApp);
      expect(deployed(movedApp)).toBe(true);
      fs.rmSync(moved, { recursive: true, force: true });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }, 240_000);

  it("keeps a linked package's assets when the checkout moves and the package stays", async () => {
    // The SSR entry lives in an npm-linked package outside the checkout.
    // Moving the checkout to a deeper directory (the package stays at its
    // absolute location) and rebuilding only the client must not read the
    // entry as deleted, because its file still exists where the recorded
    // root said.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-ext-"));
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "adapter-vite-mv-"),
    );
    try {
      const linked = path.join(outside, "catalogue-plugin");
      const entry = path.join(linked, "entry.mjs");
      const appRoot = path.join(workspace, "apps", "store");
      const writeAt = (base: string, file: string, content: string) => {
        const absolute = path.join(base, file);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, content);
      };
      writeAt(
        linked,
        "entry.mjs",
        'export const imageUrl = "/media/cat.svg";\n',
      );
      writeAt(appRoot, "index.html", "<html><body>store</body></html>");
      writeAt(
        appRoot,
        "amplify.jsonc",
        '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
      );
      writeAt(
        appRoot,
        "server.mjs",
        'import * as http from "node:http";\nimport { imageUrl } from "./dist/server/catalogue.js";\nhttp.createServer((req, res) => res.end(imageUrl)).listen(process.env.PORT, process.env.HOST);\n',
      );
      const emitter = {
        name: "catalogue-emitter",
        generateBundle(this: unknown) {
          (this as { emitFile(file: object): void }).emitFile({
            type: "asset",
            fileName: "media/cat.svg",
            source: "<svg>cat</svg>",
          });
        },
      };
      const ssrAt = (root: string) =>
        build({
          root,
          logLevel: "error",
          configFile: false,
          plugins: [amplify(), emitter],
          build: {
            ssr: true,
            outDir: "dist/server",
            rollupOptions: {
              input: entry,
              output: { entryFileNames: "catalogue.js" },
            },
          },
        });
      const clientAt = (root: string) =>
        build({
          root,
          logLevel: "error",
          configFile: false,
          plugins: [amplify()],
          build: { outDir: "dist/client" },
        });
      const deployed = (root: string) =>
        fs.existsSync(
          path.join(root, ".amplify", "static", "media", "cat.svg"),
        );

      await ssrAt(appRoot);
      await clientAt(appRoot);
      expect(deployed(appRoot)).toBe(true);

      // Move the checkout deeper. The linked package stays in place.
      const movedBase = fs.mkdtempSync(
        path.join(os.tmpdir(), "adapter-vite-mv2-"),
      );
      const movedApp = path.join(
        movedBase,
        "jobs",
        "checkout",
        "apps",
        "store",
      );
      fs.mkdirSync(path.dirname(movedApp), { recursive: true });
      fs.cpSync(appRoot, movedApp, { recursive: true });
      await clientAt(movedApp);
      expect(deployed(movedApp)).toBe(true);
      fs.rmSync(movedBase, { recursive: true, force: true });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }, 240_000);

  it("keeps a plugin-provided virtual renderer's assets across the client build", async () => {
    // A resolveId/load plugin supplies the entry (`virtual:catalogue` or a
    // generated absolute id with no backing file). The client build must not
    // prune it as a deleted entry file.
    write("vite.virtual.mjs", "export default {};\n");
    const virtualPlugin = {
      name: "catalogue-provider",
      resolveId(source: string) {
        return source === "virtual:catalogue" ? source : null;
      },
      load(id: string) {
        return id === "virtual:catalogue"
          ? 'export const imageUrl = "/media/cat.svg";'
          : null;
      },
      generateBundle() {
        (this as unknown as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "media/cat.svg",
          source: "<svg>cat</svg>",
        });
      },
    };
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.virtual.mjs"),
      plugins: [amplify(), virtualPlugin],
      build: {
        ssr: true,
        outDir: "dist/server",
        rollupOptions: {
          input: "virtual:catalogue",
          output: { entryFileNames: "catalogue.js" },
        },
      },
    });
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.virtual.mjs"),
      plugins: [amplify()],
      build: { outDir: "dist/client" },
    });
    expect(fs.existsSync(deployedSvg("cat.svg"))).toBe(true);
    expect(
      readManifest().routes.some((route: { source: string }) =>
        route.source.includes("cat\\.svg"),
      ),
    ).toBe(true);
  }, 180_000);

  it("fails the first build that merges two producers' different bytes at one URL", async () => {
    writeClashSources();
    await clashInput("first");
    // With nothing deployed yet there is nothing to protect. A server-only
    // build records its outputs and defers every shared-URL decision to the
    // build that merges the halves, which knows the client's own inventory:
    // a client-owned URL must not fail a clean first build over a
    // renderer-side dispute.
    await clashInput("second");
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(root, ".amplify", "server-assets.json")),
    ).toBe(true);
    // The merge point fails: the client does not emit this URL, and the two
    // producers never agreed on it.
    await expect(clashClient()).rejects.toThrow(/different bytes/);
  }, 180_000);

  it("fails the refresh that would overwrite another live producer's deployed copy", async () => {
    writeClashSources();
    await clashInput("first");
    await clashClient();
    const statePath = path.join(root, ".amplify", "server-assets.json");
    const stateBytes = fs.readFileSync(statePath, "utf8");
    await expect(clashInput("second")).rejects.toThrow(/different bytes/);
    // The failed refresh mutates nothing. The deployment still serves the
    // first producer's bytes under its manifest, and the rejected candidate
    // is not recorded as a producer: its record commits only when its
    // packaging succeeds, so the original build commands still work.
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      ),
    ).toBe("<svg>first</svg>");
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(true);
    expect(fs.readFileSync(statePath, "utf8")).toBe(stateBytes);
    const retained = await packagedComputeAnswer("/api");
    expect(retained.status).toBe(200);
    await clashInput("first");
    await clashClient();
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "media", "shared.svg"),
        "utf8",
      ),
    ).toBe("<svg>first</svg>");
  }, 180_000);

  it("serves an absolute CDN base from its URL pathname", async () => {
    // With an absolute base such as "https://static.example.org/shop/", the
    // origin must serve the generated pathname /shop/..., whichever build
    // copies the assets.
    write("src-server/renderer.mjs", "export const render = () => 'r';\n");
    write("vite.cdn.mjs", "export default {};\n");
    const cdn = "https://static.example.org/shop/";
    const rules = [{ path: "/media/**", cacheControl: "no-store" }];
    const ssr = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.cdn.mjs"),
        base: cdn,
        plugins: [
          amplify({ headers: rules }),
          svgEmitter("logo.svg", "<svg>logo</svg>"),
        ],
        build: { ssr: "src-server/renderer.mjs", outDir: "dist/server" },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.cdn.mjs"),
        base: cdn,
        plugins: [amplify({ headers: rules })],
        build: { outDir: "dist/client" },
      });

    await ssr();
    await client();
    const deployed = path.join(
      root,
      ".amplify",
      "static",
      "shop",
      "media",
      "logo.svg",
    );
    expect(fs.readFileSync(deployed, "utf8")).toBe("<svg>logo</svg>");
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "media", "logo.svg")),
    ).toBe(false);
    const route = () =>
      readManifest().routes.find((candidate: { source: string }) =>
        candidate.source.includes("logo"),
      );
    expect(route().source).toBe("^/shop/media/logo\\.svg$");
    expect(route().target.cacheControl).toBe("no-store");

    // The refresh path lands on the same pathname with the same policy.
    await ssr();
    expect(fs.readFileSync(deployed, "utf8")).toBe("<svg>logo</svg>");
    expect(route().source).toBe("^/shop/media/logo\\.svg$");
    expect(route().target.cacheControl).toBe("no-store");
  }, 240_000);

  it("applies a cacheControl rule identically in either build order, under nested bases", async () => {
    // Client base /shop/, renderer base /shop/print/, rule "/print/media/**".
    // The rule is relative to the client's base, so the policy must not
    // depend on which build deployed the file.
    write("src-server/renderer.mjs", "export const render = () => 'r';\n");
    write("vite.nested.mjs", "export default {};\n");
    const rules = [{ path: "/print/media/**", cacheControl: "no-store" }];
    const ssr = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.nested.mjs"),
        base: "/shop/print/",
        plugins: [
          amplify({ headers: rules }),
          svgEmitter("logo.svg", "<svg>logo</svg>"),
        ],
        build: { ssr: "src-server/renderer.mjs", outDir: "dist/server" },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.nested.mjs"),
        base: "/shop/",
        plugins: [amplify({ headers: rules })],
        build: { outDir: "dist/client" },
      });
    const policy = () => {
      const routes = readManifest().routes as Array<{
        source: string;
        target?: { kind?: string; cacheControl?: string };
      }>;
      const match = routes.find(
        (route) =>
          route.source.includes("logo") && route.target?.kind === "static",
      );
      return match?.target?.cacheControl;
    };

    // Server first, client merges: the plan computes the policy.
    await ssr();
    await client();
    expect(policy()).toBe("no-store");
    // Client first, refresh re-adds the route: same rule anchor, same policy.
    await ssr();
    expect(policy()).toBe("no-store");

    // A rule spelled against the renderer's own base matches nowhere, in
    // both paths alike.
    const rendereRelative = [{ path: "/media/**", cacheControl: "no-store" }];
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.nested.mjs"),
      base: "/shop/print/",
      plugins: [
        amplify({ headers: rendereRelative }),
        svgEmitter("logo.svg", "<svg>logo</svg>"),
      ],
      build: { ssr: "src-server/renderer.mjs", outDir: "dist/server" },
    });
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.nested.mjs"),
      base: "/shop/",
      plugins: [amplify({ headers: rendereRelative })],
      build: { outDir: "dist/client" },
    });
    expect(policy()).toBe("public, max-age=0, s-maxage=3600");
    await build({
      root,
      logLevel: "error",
      configFile: path.join(root, "vite.nested.mjs"),
      base: "/shop/print/",
      plugins: [
        amplify({ headers: rendereRelative }),
        svgEmitter("logo.svg", "<svg>logo</svg>"),
      ],
      build: { ssr: "src-server/renderer.mjs", outDir: "dist/server" },
    });
    expect(policy()).toBe("public, max-age=0, s-maxage=3600");
  }, 240_000);

  it("keeps a frozen disputed file routed after a client-only rebuild", async () => {
    // Two renderers diverge on one URL, and the deployment freezes it at the
    // published bytes. A later client-only build must keep serving that held
    // copy at its exact route, not hand the URL to the page server.
    writeClashSources();
    write(
      "server.mjs",
      `import * as http from "node:http";
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ page: req.url }));
});
server.listen(process.env.PORT, process.env.HOST);
`,
    );
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "server.mjs", "routes": ["/"] } } }',
    );
    const ssr = (name: string, bytes: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        base: "/render/",
        plugins: [amplify(), svgEmitter("shared.svg", bytes)],
        build: {
          ssr: `src-server/${name}.mjs`,
          outDir: `dist/${name}`,
          rollupOptions: { output: { entryFileNames: `${name}.mjs` } },
        },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.clash.mjs"),
        base: "/shop/",
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });

    await client();
    await ssr("first", "<svg>one</svg>");
    await ssr("second", "<svg>one</svg>");
    // The producers diverge, and the second refresh freezes the published
    // copy.
    await ssr("first", "<svg>alpha</svg>");
    await ssr("second", "<svg>beta</svg>");
    const deployed = path.join(
      root,
      ".amplify",
      "static",
      "render",
      "media",
      "shared.svg",
    );
    expect(fs.readFileSync(deployed, "utf8")).toBe("<svg>alpha</svg>");

    // The client-only rebuild keeps the held copy and its exact route ahead
    // of the page server.
    await client();
    expect(fs.readFileSync(deployed, "utf8")).toBe("<svg>alpha</svg>");
    expect(
      readManifest().routes.some(
        (route: { source: string }) =>
          route.source === "^/render/media/shared\\.svg$",
      ),
    ).toBe(true);
  }, 240_000);

  it("publishes through a symlinked .amplify without losing the previous release", async () => {
    // A prebuilt pipeline links `.amplify` to a separate artifact location.
    // Staging lives inside `.amplify`, so publishing stays a rename on the
    // artifact's own filesystem and the manifest is replaced, never removed
    // first.
    write("vite.volume.mjs", "export default {};\n");
    fs.rmSync(path.join(root, "amplify.jsonc"));
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.volume.mjs"),
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });
    await client();
    const amplifyDir = path.join(root, ".amplify");
    const volume = fs.mkdtempSync(path.join(os.tmpdir(), "vite-volume-"));
    try {
      fs.cpSync(amplifyDir, volume, { recursive: true });
      fs.rmSync(amplifyDir, { recursive: true });
      fs.symlinkSync(volume, amplifyDir, "dir");

      write("index.html", "<!doctype html><title>Store two</title>");
      await client();
      expect(
        fs.readFileSync(path.join(volume, "static", "index.html"), "utf8"),
      ).toContain("Store two");
      expect(fs.existsSync(path.join(volume, "deployment-manifest.json"))).toBe(
        true,
      );
      expect(
        fs
          .readdirSync(volume)
          .filter(
            (name) => name.startsWith(".stage-") || name.startsWith(".retire-"),
          ),
      ).toEqual([]);
    } finally {
      fs.rmSync(volume, { recursive: true, force: true });
    }
  }, 240_000);

  it("removes an empty directory in the file's way, and rejects a populated one naming both owners", async () => {
    // A client plugin leaves an empty dist/client/catalog/ while the renderer
    // emits an extensionless file at /catalog. Nothing needs the empty
    // directory, so the file installs. A directory with real client files is
    // a genuine shape conflict, and the merge fails naming both owners.
    write("src-server/renderer.mjs", "export const render = () => 'r';\n");
    write("vite.shape.mjs", "export default {};\n");
    const emitAt = (fileName: string, bytes: string) => ({
      name: "shape-emitter",
      generateBundle(this: unknown) {
        (this as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName,
          source: bytes,
        });
      },
    });
    const ssr = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.shape.mjs"),
        plugins: [amplify(), emitAt("catalog", "<svg>logo</svg>")],
        build: { ssr: "src-server/renderer.mjs", outDir: "dist/server" },
      });
    const clientDirMaker = (make: () => void) => ({
      name: "branding-dir",
      writeBundle() {
        make();
      },
    });
    const client = (make: () => void) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.shape.mjs"),
        plugins: [amplify(), clientDirMaker(make)],
        build: { outDir: "dist/client" },
      });

    // Empty directory: pruned, the file serves.
    await client(() =>
      fs.mkdirSync(path.join(root, "dist", "client", "catalog"), {
        recursive: true,
      }),
    );
    await ssr();
    const deployed = path.join(root, ".amplify", "static", "catalog");
    expect(fs.statSync(deployed).isFile()).toBe(true);
    expect(fs.readFileSync(deployed, "utf8")).toBe("<svg>logo</svg>");

    // Populated directory: the merge fails naming the blocking owner, and
    // the existing artifact survives.
    const manifestPath = path.join(
      root,
      ".amplify",
      "deployment-manifest.json",
    );
    const manifestBytes = fs.readFileSync(manifestPath, "utf8");
    await expect(
      client(() =>
        write(path.join("dist", "client", "catalog", "intro.txt"), "intro"),
      ),
    ).rejects.toThrow(/catalog\/intro\.txt.*client build/s);
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBytes);
    expect(fs.readFileSync(deployed, "utf8")).toBe("<svg>logo</svg>");
  }, 240_000);

  it("regenerates clean URLs when an SSR refresh changes the html documents", async () => {
    // A renderer imports alpha.html?url, then beta.html instead. The
    // SSR-only refresh gives beta the same extensionless route a fresh build
    // plans, drops alpha's, and keeps the rule-driven cache policy: the
    // refreshed manifest equals the fresh one as a set.
    write("alpha.html", "<!doctype html><title>Old document</title>");
    write("beta.html", "<!doctype html><title>New document</title>");
    write("vite.docs.mjs", "export default {};\n");
    const rules = [{ path: "/docs/**", cacheControl: "no-store" }];
    const renderer = (name: string) =>
      write(
        "src-server/renderer.mjs",
        `import doc from "../${name}.html?url&no-inline";\nexport const render = () => doc;\n`,
      );
    const ssr = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.docs.mjs"),
        base: "/shop/",
        appType: "mpa",
        plugins: [amplify({ headers: rules })],
        build: {
          ssr: "src-server/renderer.mjs",
          outDir: "dist/server",
          emitAssets: true,
          ssrEmitAssets: true,
          assetsInlineLimit: 0,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.docs.mjs"),
        base: "/shop/",
        appType: "mpa",
        plugins: [amplify({ headers: rules })],
        build: { outDir: "dist/client" },
      });

    renderer("alpha");
    await ssr();
    await client();
    const sources = () =>
      readManifest().routes.map((route: { source: string }) => route.source);
    expect(sources()).toContain("^/shop/docs/alpha$");

    renderer("beta");
    await ssr();
    const refreshed = readManifest().routes;
    const refreshedSources = sources();
    expect(refreshedSources).not.toContain("^/shop/docs/alpha$");
    expect(refreshedSources).not.toContain("^/shop/docs/alpha\\.html$");
    expect(refreshedSources).toContain("^/shop/docs/beta$");
    const exact = refreshed.find(
      (route: { source: string }) =>
        route.source === "^/shop/docs/beta\\.html$",
    );
    expect(exact.target.cacheControl).toBe("no-store");
    const clean = refreshed.find(
      (route: { source: string }) => route.source === "^/shop/docs/beta$",
    );
    expect(clean.target.kind).toBe("rewrite");
    expect(clean.condition).toBeDefined();

    // The refreshed manifest and a fresh build of the same source agree.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    await ssr();
    await client();
    const serialize = (routes: unknown[]) =>
      [...routes.map((route) => JSON.stringify(route))].sort();
    expect(serialize(refreshed)).toEqual(serialize(readManifest().routes));
  }, 240_000);

  it("infers the client's appType from a retained plan without the record", async () => {
    // A state without staticAppType leaves the retained plan to identify the
    // client's routing contract: a custom client's plan has no rewrites and
    // an mpa one's does. The renderer's own appType must decide neither.
    write("alpha.html", "<!doctype html><title>Old document</title>");
    write("beta.html", "<!doctype html><title>New document</title>");
    write("vite.inferred.mjs", "export default {};\n");
    const renderer = (name: string) =>
      write(
        "src-server/renderer.mjs",
        `import doc from "../${name}.html?url&no-inline";\nexport { doc };\n`,
      );
    const ssr = (appType: "spa" | "mpa" | "custom") =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.inferred.mjs"),
        base: "/shop/",
        appType,
        plugins: [amplify()],
        build: {
          ssr: "src-server/renderer.mjs",
          outDir: "dist/server",
          emitAssets: true,
          ssrEmitAssets: true,
          assetsInlineLimit: 0,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      });
    const client = (appType: "spa" | "mpa" | "custom") =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.inferred.mjs"),
        base: "/shop/",
        appType,
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });
    const sources = () =>
      readManifest().routes.map((route: { source: string }) => route.source);
    const stripAppType = () => {
      const statePath = path.join(root, ".amplify", "server-assets.json");
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      delete state.staticAppType;
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    };

    // Custom client, spa renderer: the refresh must not mint a clean URL.
    renderer("alpha");
    await ssr("spa");
    await client("custom");
    stripAppType();
    renderer("beta");
    await ssr("spa");
    expect(sources()).toContain("^/shop/docs/beta\\.html$");
    expect(sources()).not.toContain("^/shop/docs/beta$");

    // Mpa client, custom renderer: the refresh must keep clean URLs alive.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    renderer("alpha");
    await ssr("custom");
    await client("mpa");
    stripAppType();
    renderer("beta");
    await ssr("custom");
    expect(sources()).toContain("^/shop/docs/beta$");
    expect(sources()).not.toContain("^/shop/docs/alpha$");
  }, 240_000);

  it("falls back to the client's resolved appType when the retained plan is ambiguous", async () => {
    // An MPA client with a JavaScript entry and no HTML output leaves a plan
    // with no rewrites and no html, which the plan alone cannot tell apart
    // from a custom app. The client's resolved config then decides. An
    // unambiguous plan still decides for itself.
    write("src/client-entry.mjs", "document.title = 'app';\n");
    write("badge.svg", "<svg>badge</svg>");
    write("beta.html", "<!doctype html><title>New document</title>");
    const configFile = (appType: string) =>
      write("vite.sparse.mjs", `export default { appType: "${appType}" };\n`);
    const renderer = (withDocument: boolean) =>
      write(
        "src-server/renderer.mjs",
        withDocument
          ? 'import doc from "../beta.html?url&no-inline";\nimport badge from "../badge.svg";\nexport const assets = { doc, badge };\n'
          : 'import badge from "../badge.svg";\nexport const assets = { badge };\n',
      );
    const ssr = (appType: "spa" | "mpa" | "custom") =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.sparse.mjs"),
        base: "/shop/",
        appType,
        plugins: [amplify()],
        build: {
          ssr: "src-server/renderer.mjs",
          outDir: "dist/server",
          emitAssets: true,
          ssrEmitAssets: true,
          assetsInlineLimit: 0,
          copyPublicDir: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      });
    const client = (appType: "spa" | "mpa" | "custom") =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.sparse.mjs"),
        base: "/shop/",
        appType,
        plugins: [amplify()],
        build: {
          outDir: "dist/client",
          rollupOptions: { input: path.join(root, "src/client-entry.mjs") },
        },
      });
    const sources = () =>
      readManifest().routes.map((route: { source: string }) => route.source);
    const stripAppType = () => {
      const statePath = path.join(root, ".amplify", "server-assets.json");
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      delete state.staticAppType;
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    };

    // MPA halves: the first renderer-emitted document earns its clean URL.
    configFile("mpa");
    renderer(false);
    await ssr("mpa");
    await client("mpa");
    stripAppType();
    renderer(true);
    await ssr("mpa");
    expect(sources()).toContain("^/shop/docs/beta\\.html$");
    expect(sources()).toContain("^/shop/docs/beta$");

    // Custom halves over the same ambiguous plan: exact URL only.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    configFile("custom");
    renderer(false);
    await ssr("custom");
    await client("custom");
    stripAppType();
    renderer(true);
    await ssr("custom");
    expect(sources()).toContain("^/shop/docs/beta\\.html$");
    expect(sources()).not.toContain("^/shop/docs/beta$");
  }, 240_000);

  it("resolves an ambiguous plan with the client half of a split appType config", async () => {
    // A function config gives the renderer invocation a different appType
    // than the client's. With an ambiguous retained plan (no rewrites, no
    // html), the refresh re-resolves the config file as a client build
    // would, because the client's half owns routing whichever half runs.
    write("src/client-entry.mjs", "document.title = 'app';\n");
    write("badge.svg", "<svg>badge</svg>");
    write("beta.html", "<!doctype html><title>New document</title>");
    const configFile = (client: string, ssr: string) =>
      write(
        "vite.split.mjs",
        `export default ({ isSsrBuild }) => ({ appType: isSsrBuild ? "${ssr}" : "${client}" });\n`,
      );
    const renderer = (withDocument: boolean) =>
      write(
        "src-server/renderer.mjs",
        withDocument
          ? 'import doc from "../beta.html?url&no-inline";\nimport badge from "../badge.svg";\nexport const assets = { doc, badge };\n'
          : 'import badge from "../badge.svg";\nexport const assets = { badge };\n',
      );
    const ssr = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.split.mjs"),
        base: "/shop/",
        plugins: [amplify()],
        build: {
          ssr: "src-server/renderer.mjs",
          outDir: "dist/server",
          emitAssets: true,
          ssrEmitAssets: true,
          assetsInlineLimit: 0,
          copyPublicDir: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.split.mjs"),
        base: "/shop/",
        plugins: [amplify()],
        build: {
          outDir: "dist/client",
          rollupOptions: { input: path.join(root, "src/client-entry.mjs") },
        },
      });
    const sources = () =>
      readManifest().routes.map((route: { source: string }) => route.source);
    const stripAppType = () => {
      const statePath = path.join(root, ".amplify", "server-assets.json");
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      delete state.staticAppType;
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    };

    // MPA client, custom renderer: the document earns its clean URL.
    configFile("mpa", "custom");
    renderer(false);
    await ssr();
    await client();
    stripAppType();
    renderer(true);
    await ssr();
    expect(sources()).toContain("^/shop/docs/beta\\.html$");
    expect(sources()).toContain("^/shop/docs/beta$");

    // Custom client, MPA renderer: exact URL only.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    configFile("custom", "mpa");
    renderer(false);
    await ssr();
    await client();
    stripAppType();
    renderer(true);
    await ssr();
    expect(sources()).toContain("^/shop/docs/beta\\.html$");
    expect(sources()).not.toContain("^/shop/docs/beta$");
  }, 240_000);

  it("resolves an ambiguous plan through plugin config hooks and implicit defaults", async () => {
    // The client's appType can come from a plugin's config hook, or be
    // Vite's implicit spa default, and a raw config-file read sees neither.
    // The refresh resolves the config through Vite's full pipeline as a
    // client build would.
    write("src/client-entry.mjs", "document.title = 'app';\n");
    write("badge.svg", "<svg>badge</svg>");
    write("beta.html", "<!doctype html><title>New document</title>");
    write(
      "vite.hooked.mjs",
      `export default ({ isSsrBuild }) => ({
  appType: isSsrBuild ? "custom" : undefined,
  plugins: [
    {
      name: "routing-contract",
      config(c, env) {
        if (!env.isSsrBuild) return { appType: "mpa" };
      },
    },
  ],
});
`,
    );
    const renderer = (withDocument: boolean) =>
      write(
        "src-server/renderer.mjs",
        withDocument
          ? 'import doc from "../beta.html?url&no-inline";\nimport badge from "../badge.svg";\nexport const assets = { doc, badge };\n'
          : 'import badge from "../badge.svg";\nexport const assets = { badge };\n',
      );
    const ssr = (configFile: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, configFile),
        base: "/shop/",
        plugins: [amplify()],
        build: {
          ssr: "src-server/renderer.mjs",
          outDir: "dist/server",
          emitAssets: true,
          ssrEmitAssets: true,
          assetsInlineLimit: 0,
          copyPublicDir: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      });
    const client = (configFile: string) =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, configFile),
        base: "/shop/",
        plugins: [amplify()],
        build: {
          outDir: "dist/client",
          rollupOptions: { input: path.join(root, "src/client-entry.mjs") },
        },
      });
    const sources = () =>
      readManifest().routes.map((route: { source: string }) => route.source);
    const stripAppType = () => {
      const statePath = path.join(root, ".amplify", "server-assets.json");
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      delete state.staticAppType;
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    };

    // The plugin gives the client mpa while the renderer resolves custom.
    renderer(false);
    await ssr("vite.hooked.mjs");
    await client("vite.hooked.mjs");
    stripAppType();
    renderer(true);
    await ssr("vite.hooked.mjs");
    expect(sources()).toContain("^/shop/docs/beta\\.html$");
    expect(sources()).toContain("^/shop/docs/beta$");

    // No appType anywhere: the client's implicit spa default decides.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    write(
      "vite.implicit.mjs",
      'export default ({ isSsrBuild }) => ({ appType: isSsrBuild ? "custom" : undefined });\n',
    );
    renderer(false);
    await ssr("vite.implicit.mjs");
    await client("vite.implicit.mjs");
    stripAppType();
    renderer(true);
    await ssr("vite.implicit.mjs");
    expect(sources()).toContain("^/shop/docs/beta$");
  }, 240_000);

  it("resolves an ambiguous plan with the client default mode, not the renderer's", async () => {
    // A config keys appType on the mode (`--mode site` for the client,
    // `--mode renderer` for SSR). The refresh runs under the renderer's
    // mode, which is the wrong half, so the re-resolution uses the client
    // default, production.
    write("src/client-entry.mjs", "document.title = 'app';\n");
    write("badge.svg", "<svg>badge</svg>");
    write("beta.html", "<!doctype html><title>New document</title>");
    const configFile = (client: string, renderer: string) =>
      write(
        "vite.mode.mjs",
        `export default ({ mode }) => ({ appType: mode === "renderer" ? "${renderer}" : "${client}" });\n`,
      );
    const renderer = (withDocument: boolean) =>
      write(
        "src-server/renderer.mjs",
        withDocument
          ? 'import doc from "../beta.html?url&no-inline";\nimport badge from "../badge.svg";\nexport const assets = { doc, badge };\n'
          : 'import badge from "../badge.svg";\nexport const assets = { badge };\n',
      );
    const ssr = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.mode.mjs"),
        mode: "renderer",
        base: "/shop/",
        plugins: [amplify()],
        build: {
          ssr: "src-server/renderer.mjs",
          outDir: "dist/server",
          emitAssets: true,
          ssrEmitAssets: true,
          assetsInlineLimit: 0,
          copyPublicDir: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.mode.mjs"),
        mode: "site",
        base: "/shop/",
        plugins: [amplify()],
        build: {
          outDir: "dist/client",
          rollupOptions: { input: path.join(root, "src/client-entry.mjs") },
        },
      });
    const sources = () =>
      readManifest().routes.map((route: { source: string }) => route.source);
    const stripAppType = () => {
      const statePath = path.join(root, ".amplify", "server-assets.json");
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      delete state.staticAppType;
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    };

    configFile("mpa", "custom");
    renderer(false);
    await ssr();
    await client();
    stripAppType();
    renderer(true);
    await ssr();
    expect(sources()).toContain("^/shop/docs/beta$");

    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    configFile("custom", "mpa");
    renderer(false);
    await ssr();
    await client();
    stripAppType();
    renderer(true);
    await ssr();
    expect(sources()).toContain("^/shop/docs/beta\\.html$");
    expect(sources()).not.toContain("^/shop/docs/beta$");
  }, 240_000);

  it("packages the compute with the directory the build was invoked from", async () => {
    // An npm-workspace app develops from apps/store while the Amplify
    // project root is the repository. The packaged process starts where the
    // build command ran, so project-relative reads keep dev parity.
    const appRoot = path.join(root, "apps", "store");
    write("apps/store/content/en.txt", "Storefront copy\n");
    write("content/en.txt", "Company copy\n");
    write(
      "apps/store/index.html",
      '<!doctype html><title>store</title><script type="module" src="/main.js"></script>',
    );
    write("apps/store/main.js", "document.title = 'store';\n");
    write(
      "apps/store/src-server/handler.mjs",
      `import fs from "node:fs/promises";
export default async () => {
  try {
    const text = await fs.readFile("content/en.txt", "utf8");
    return new Response(text.trim());
  } catch (err) {
    return new Response(err.code ?? "ERR", { status: 500 });
  }
};
`,
    );
    write("amplify.jsonc", "{}\n");
    const include = ["apps/store/content/en.txt"];
    const fromStore = async (overrides: InlineConfig) => {
      const previous = process.cwd();
      process.chdir(appRoot);
      try {
        await build({
          root: appRoot,
          logLevel: "error",
          configFile: false,
          plugins: [amplify({ ssr: { include } })],
          ...overrides,
        });
      } finally {
        process.chdir(previous);
      }
    };
    await fromStore({ build: { outDir: "dist/client" } });
    await fromStore({
      build: {
        ssr: "src-server/handler.mjs",
        outDir: "dist/server",
        rollupOptions: { output: { entryFileNames: "handler.mjs" } },
      },
    });
    const locale = await packagedComputeAnswer("/locale");
    expect(locale.status).toBe(200);
    expect(locale.body).toBe("Storefront copy");
  }, 240_000);

  it("the multiplexed API starts in its own build's directory", async () => {
    // The page renderer builds from apps/store and the declared API's entry
    // from the repository root. The API child's cwd follows the build that
    // produced the API's entry, not the page's.
    const appRoot = path.join(root, "apps", "store");
    write("apps/store/content/edition.txt", "STOREFRONT\n");
    write("content/edition.txt", "CORPORATE\n");
    write(
      "apps/store/index.html",
      '<!doctype html><title>store</title><script type="module" src="/main.js"></script>',
    );
    write("apps/store/main.js", "document.title = 'store';\n");
    write(
      "apps/store/src-server/handler.mjs",
      `import fs from "node:fs/promises";
export default async () => {
  try {
    const text = await fs.readFile("content/edition.txt", "utf8");
    return new Response(text.trim());
  } catch (err) {
    return new Response(err.code ?? "ERR", { status: 500 });
  }
};
`,
    );
    write(
      "apps/store/src-server/feed.mjs",
      `import http from "node:http";
import fs from "node:fs";
const server = http.createServer((req, res) => {
  try {
    res.end(fs.readFileSync("content/edition.txt", "utf8").trim());
  } catch (err) {
    res.statusCode = 500;
    res.end(err.code ?? "ERR");
  }
});
server.listen(Number(process.env.PORT), process.env.HOST);
`,
    );
    write(
      "amplify.jsonc",
      JSON.stringify({
        servers: {
          api: {
            entrypoint: "apps/store/dist/feeds/feed.mjs",
            routes: ["/api"],
            include: ["content/edition.txt", "apps/store/content/edition.txt"],
          },
        },
      }),
    );
    const scopeDir = path.join(root, "node_modules", "@aws-amplifygen3");
    const packagesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
    );
    fs.mkdirSync(scopeDir, { recursive: true });
    for (const [name, dir] of [
      ["adapter-vite", "vite"],
      ["adapter-nodejs", "nodejs"],
      ["deployment-manifest", "deployment-manifest"],
      ["nodejs-server-runtime", "nodejs-server-runtime"],
    ] as const) {
      fs.symlinkSync(path.join(packagesDir, dir), path.join(scopeDir, name));
    }
    fs.symlinkSync(
      path.dirname(createRequire(import.meta.url).resolve("vite/package.json")),
      path.join(root, "node_modules", "vite"),
    );
    write(
      "apps/store/vite.envs.mjs",
      `import { fileURLToPath } from "node:url";
import { amplify } from "@aws-amplifygen3/adapter-vite";
const entry = (name) => fileURLToPath(new URL(name, import.meta.url));
export default {
  logLevel: "error",
  plugins: [
    amplify({
      ssr: {
        entry: "entry.mjs",
        include: ["apps/store/content/edition.txt", "content/edition.txt"],
      },
    }),
  ],
  environments: {
    client: { build: { outDir: "dist/client" } },
    ssr: {
      consumer: "server",
      build: {
        ssr: "src-server/handler.mjs",
        outDir: "dist/server",
        rollupOptions: {
          input: entry("./src-server/handler.mjs"),
          output: { entryFileNames: "entry.mjs" },
        },
      },
    },
    feeds: {
      consumer: "server",
      build: {
        ssr: true,
        outDir: "dist/feeds",
        rollupOptions: {
          input: entry("./src-server/feed.mjs"),
          output: { entryFileNames: "feed.mjs" },
        },
      },
    },
  },
  builder: { sharedPlugins: true },
};
`,
    );
    write(
      "phase.mjs",
      `import { createBuilder } from "vite";
import path from "node:path";
const builder = await createBuilder({
  root: path.resolve(process.argv[2]),
  configFile: path.resolve(process.argv[2], "vite.envs.mjs"),
});
await builder.build(builder.environments[process.argv[3]]);
`,
    );
    const phaseFrom = (cwd: string, env: string) => {
      execFileSync(
        process.execPath,
        [path.join(root, "phase.mjs"), appRoot, env],
        { cwd, stdio: "pipe", timeout: 180_000 },
      );
    };
    phaseFrom(appRoot, "client");
    phaseFrom(root, "feeds");
    phaseFrom(appRoot, "ssr");
    const page = await packagedComputeAnswer("/locale");
    expect(page.body).toBe("STOREFRONT");
    const api = await packagedComputeAnswer("/api/edition");
    expect(api.body).toBe("CORPORATE");
  }, 240_000);

  it("the packaged compute carries the API's empty build directory", async () => {
    // The API builds from tools/release, where nothing needs packaging. The
    // artifact must still carry that directory, because the API child
    // starts there. The page keeps its own directory.
    const appRoot = path.join(root, "apps", "store");
    const toolsDir = path.join(root, "tools", "release");
    write("apps/store/content/edition.txt", "STOREFRONT\n");
    write("content/edition.txt", "CORPORATE\n");
    write("tools/release/notes.txt", "build tools only\n");
    write(
      "apps/store/index.html",
      '<!doctype html><title>store</title><script type="module" src="/main.js"></script>',
    );
    write("apps/store/main.js", "document.title = 'store';\n");
    write(
      "apps/store/src-server/handler.mjs",
      `import fs from "node:fs/promises";
export default async () => {
  try {
    const text = await fs.readFile("content/edition.txt", "utf8");
    return new Response(text.trim());
  } catch (err) {
    return new Response(err.code ?? "ERR", { status: 500 });
  }
};
`,
    );
    write(
      "apps/store/src-server/feed.mjs",
      `import http from "node:http";
import fs from "node:fs";
const server = http.createServer((req, res) => {
  try {
    res.end(fs.readFileSync("../../content/edition.txt", "utf8").trim());
  } catch (err) {
    res.statusCode = 500;
    res.end(err.code ?? "ERR");
  }
});
server.listen(Number(process.env.PORT), process.env.HOST);
`,
    );
    write(
      "amplify.jsonc",
      JSON.stringify({
        servers: {
          api: {
            entrypoint: "apps/store/dist/feeds/feed.mjs",
            routes: ["/api"],
            include: ["content/edition.txt", "apps/store/content/edition.txt"],
          },
        },
      }),
    );
    const scopeDir = path.join(root, "node_modules", "@aws-amplifygen3");
    const packagesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
    );
    fs.mkdirSync(scopeDir, { recursive: true });
    for (const [name, dir] of [
      ["adapter-vite", "vite"],
      ["adapter-nodejs", "nodejs"],
      ["deployment-manifest", "deployment-manifest"],
      ["nodejs-server-runtime", "nodejs-server-runtime"],
    ] as const) {
      fs.symlinkSync(path.join(packagesDir, dir), path.join(scopeDir, name));
    }
    fs.symlinkSync(
      path.dirname(createRequire(import.meta.url).resolve("vite/package.json")),
      path.join(root, "node_modules", "vite"),
    );
    write(
      "apps/store/vite.envs.mjs",
      `import { fileURLToPath } from "node:url";
import { amplify } from "@aws-amplifygen3/adapter-vite";
const entry = (name) => fileURLToPath(new URL(name, import.meta.url));
export default {
  logLevel: "error",
  plugins: [
    amplify({
      ssr: {
        entry: "entry.mjs",
        include: ["apps/store/content/edition.txt", "content/edition.txt"],
      },
    }),
  ],
  environments: {
    client: { build: { outDir: "dist/client" } },
    ssr: {
      consumer: "server",
      build: {
        ssr: "src-server/handler.mjs",
        outDir: "dist/server",
        rollupOptions: {
          input: entry("./src-server/handler.mjs"),
          output: { entryFileNames: "entry.mjs" },
        },
      },
    },
    feeds: {
      consumer: "server",
      build: {
        ssr: true,
        outDir: "dist/feeds",
        rollupOptions: {
          input: entry("./src-server/feed.mjs"),
          output: { entryFileNames: "feed.mjs" },
        },
      },
    },
  },
  builder: { sharedPlugins: true },
};
`,
    );
    write(
      "phase.mjs",
      `import { createBuilder } from "vite";
import path from "node:path";
const builder = await createBuilder({
  root: path.resolve(process.argv[2]),
  configFile: path.resolve(process.argv[2], "vite.envs.mjs"),
});
await builder.build(builder.environments[process.argv[3]]);
`,
    );
    const phaseFrom = (cwd: string, env: string) => {
      execFileSync(
        process.execPath,
        [path.join(root, "phase.mjs"), appRoot, env],
        { cwd, stdio: "pipe", timeout: 180_000 },
      );
    };
    phaseFrom(appRoot, "client");
    phaseFrom(toolsDir, "feeds");
    phaseFrom(appRoot, "ssr");
    const compute = Object.values(readManifest().compute)[0] as {
      directory: string;
    };
    const carried = path.join(
      root,
      ".amplify",
      compute.directory,
      "app",
      "tools",
      "release",
    );
    expect(fs.statSync(carried).isDirectory()).toBe(true);
    const page = await packagedComputeAnswer("/locale");
    expect(page.body).toBe("STOREFRONT");
    const api = await packagedComputeAnswer("/api/edition");
    expect(api.body).toBe("CORPORATE");
    // An artifact without the API's directory: the API starts in the
    // compute's own directory instead, and the page keeps answering.
    fs.rmSync(carried, { recursive: true });
    const fallbackPage = await packagedComputeAnswer("/locale");
    expect(fallbackPage.body).toBe("STOREFRONT");
    const fallbackApi = await packagedComputeAnswer("/api/edition");
    expect(fallbackApi.status).toBe(200);
  }, 240_000);

  it("a source API's directory never follows an unrelated rebuild", async () => {
    // The declared API is a source file no Vite build produced. It inherits
    // the compute's directory, which is pinned to the page entry's own
    // producer, so a feeds environment rebuilt from the repository root
    // cannot change what the API reads.
    const appRoot = path.join(root, "apps", "store");
    write("apps/store/content/edition.txt", "STOREFRONT\n");
    write("content/edition.txt", "CORPORATE\n");
    write(
      "apps/store/index.html",
      '<!doctype html><title>store</title><script type="module" src="/main.js"></script>',
    );
    write("apps/store/main.js", "document.title = 'store';\n");
    write(
      "apps/store/src-server/handler.mjs",
      `import fs from "node:fs/promises";
export default async () => {
  try {
    const text = await fs.readFile("content/edition.txt", "utf8");
    return new Response(text.trim());
  } catch (err) {
    return new Response(err.code ?? "ERR", { status: 500 });
  }
};
`,
    );
    write(
      "apps/store/source-api.mjs",
      `import http from "node:http";
import fs from "node:fs";
const server = http.createServer((req, res) => {
  try {
    res.end(fs.readFileSync("content/edition.txt", "utf8").trim());
  } catch (err) {
    res.statusCode = 500;
    res.end(err.code ?? "ERR");
  }
});
server.listen(Number(process.env.PORT), process.env.HOST);
`,
    );
    write(
      "apps/store/src-server/feed.mjs",
      `import http from "node:http";
const server = http.createServer((req, res) => res.end("feed"));
server.listen(Number(process.env.PORT), process.env.HOST);
`,
    );
    write(
      "amplify.jsonc",
      JSON.stringify({
        servers: {
          api: {
            entrypoint: "apps/store/source-api.mjs",
            routes: ["/api"],
            include: ["content/edition.txt", "apps/store/content/edition.txt"],
          },
        },
      }),
    );
    const scopeDir = path.join(root, "node_modules", "@aws-amplifygen3");
    const packagesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
    );
    fs.mkdirSync(scopeDir, { recursive: true });
    for (const [name, dir] of [
      ["adapter-vite", "vite"],
      ["adapter-nodejs", "nodejs"],
      ["deployment-manifest", "deployment-manifest"],
      ["nodejs-server-runtime", "nodejs-server-runtime"],
    ] as const) {
      fs.symlinkSync(path.join(packagesDir, dir), path.join(scopeDir, name));
    }
    fs.symlinkSync(
      path.dirname(createRequire(import.meta.url).resolve("vite/package.json")),
      path.join(root, "node_modules", "vite"),
    );
    write(
      "apps/store/vite.envs.mjs",
      `import { fileURLToPath } from "node:url";
import { amplify } from "@aws-amplifygen3/adapter-vite";
const entry = (name) => fileURLToPath(new URL(name, import.meta.url));
export default {
  logLevel: "error",
  plugins: [
    amplify({
      ssr: {
        entry: "entry.mjs",
        include: ["apps/store/content/edition.txt", "content/edition.txt"],
      },
    }),
  ],
  environments: {
    client: { build: { outDir: "dist/client" } },
    ssr: {
      consumer: "server",
      build: {
        ssr: "src-server/handler.mjs",
        outDir: "dist/server",
        rollupOptions: {
          input: entry("./src-server/handler.mjs"),
          output: { entryFileNames: "entry.mjs" },
        },
      },
    },
    feeds: {
      consumer: "server",
      build: {
        ssr: true,
        outDir: "dist/feeds",
        rollupOptions: {
          input: entry("./src-server/feed.mjs"),
          output: { entryFileNames: "feed.mjs" },
        },
      },
    },
  },
  builder: { sharedPlugins: true },
};
`,
    );
    write(
      "phase.mjs",
      `import { createBuilder } from "vite";
import path from "node:path";
const builder = await createBuilder({
  root: path.resolve(process.argv[2]),
  configFile: path.resolve(process.argv[2], "vite.envs.mjs"),
});
await builder.build(builder.environments[process.argv[3]]);
`,
    );
    const phaseFrom = (cwd: string, env: string) => {
      execFileSync(
        process.execPath,
        [path.join(root, "phase.mjs"), appRoot, env],
        { cwd, stdio: "pipe", timeout: 180_000 },
      );
    };
    phaseFrom(appRoot, "client");
    phaseFrom(appRoot, "ssr");
    const before = await packagedComputeAnswer("/api/edition");
    expect(before.body).toBe("STOREFRONT");
    // An unrelated environment rebuilt from the repository root: the source
    // API's reads must not move.
    phaseFrom(root, "feeds");
    const wrapper = fs.readFileSync(
      path.join(appRoot, "dist", "server", "__amplify-ssr-server.mjs"),
      "utf8",
    );
    expect(wrapper).not.toContain("workingDirectory");
    const after = await packagedComputeAnswer("/api/edition");
    expect(after.body).toBe("STOREFRONT");
    const page = await packagedComputeAnswer("/locale");
    expect(page.body).toBe("STOREFRONT");
  }, 240_000);

  it("an ancillary server environment never moves the page's directory", async () => {
    // A feeds environment built from the repository root must not change
    // where the page renderer reads its files. The compute starts in the
    // directory of the build that produced the page's entry, through later
    // feed-only and client-only passes alike.
    const appRoot = path.join(root, "apps", "store");
    write("apps/store/content/en.txt", "Storefront copy\n");
    write("content/en.txt", "Company copy\n");
    write(
      "apps/store/index.html",
      '<!doctype html><title>store</title><script type="module" src="/main.js"></script>',
    );
    write("apps/store/main.js", "document.title = 'store';\n");
    write(
      "apps/store/src-server/handler.mjs",
      `import fs from "node:fs/promises";
export default async () => {
  try {
    const text = await fs.readFile("content/en.txt", "utf8");
    return new Response(text.trim());
  } catch (err) {
    return new Response(err.code ?? "ERR", { status: 500 });
  }
};
`,
    );
    write("apps/store/src-server/feed.mjs", 'export default "daily";\n');
    write("amplify.jsonc", "{}\n");
    const scopeDir = path.join(root, "node_modules", "@aws-amplifygen3");
    const packagesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
    );
    fs.mkdirSync(scopeDir, { recursive: true });
    for (const [name, dir] of [
      ["adapter-vite", "vite"],
      ["adapter-nodejs", "nodejs"],
      ["deployment-manifest", "deployment-manifest"],
      ["nodejs-server-runtime", "nodejs-server-runtime"],
    ] as const) {
      fs.symlinkSync(path.join(packagesDir, dir), path.join(scopeDir, name));
    }
    fs.symlinkSync(
      path.dirname(createRequire(import.meta.url).resolve("vite/package.json")),
      path.join(root, "node_modules", "vite"),
    );
    write(
      "apps/store/vite.envs.mjs",
      `import { fileURLToPath } from "node:url";
import { amplify } from "@aws-amplifygen3/adapter-vite";
const entry = (name) => fileURLToPath(new URL(name, import.meta.url));
export default {
  logLevel: "error",
  plugins: [
    amplify({
      ssr: {
        entry: "entry.mjs",
        include: ["apps/store/content/en.txt", "content/en.txt"],
      },
    }),
  ],
  environments: {
    client: { build: { outDir: "dist/client" } },
    ssr: {
      consumer: "server",
      build: {
        ssr: "src-server/handler.mjs",
        outDir: "dist/server",
        rollupOptions: {
          input: entry("./src-server/handler.mjs"),
          output: { entryFileNames: "entry.mjs" },
        },
      },
    },
    feeds: {
      consumer: "server",
      build: {
        ssr: true,
        outDir: "dist/feeds",
        rollupOptions: {
          input: entry("./src-server/feed.mjs"),
          output: { entryFileNames: "feed.mjs" },
        },
      },
    },
  },
  builder: { sharedPlugins: true },
};
`,
    );
    write(
      "phase.mjs",
      `import { createBuilder } from "vite";
import path from "node:path";
const builder = await createBuilder({
  root: path.resolve(process.argv[2]),
  configFile: path.resolve(process.argv[2], "vite.envs.mjs"),
});
await builder.build(builder.environments[process.argv[3]]);
`,
    );
    const phaseFrom = (cwd: string, env: string) => {
      execFileSync(
        process.execPath,
        [path.join(root, "phase.mjs"), appRoot, env],
        { cwd, stdio: "pipe", timeout: 180_000 },
      );
    };
    phaseFrom(appRoot, "client");
    phaseFrom(appRoot, "ssr");
    phaseFrom(root, "feeds");
    let locale = await packagedComputeAnswer("/locale");
    expect(locale.body).toBe("Storefront copy");
    // A client-only refresh from the repository root keeps it too.
    phaseFrom(root, "client");
    locale = await packagedComputeAnswer("/locale");
    expect(locale.body).toBe("Storefront copy");
  }, 240_000);

  it("a client pass repackages compute with the renderer's own directory", async () => {
    // The renderer builds from apps/store and the client from the repository
    // root, then the reverse. The server build owns the packaged working
    // directory, so a client-only pass must reuse it, not impose its own
    // invocation directory.
    const appRoot = path.join(root, "apps", "store");
    write("apps/store/content/en.txt", "Storefront copy\n");
    write("content/en.txt", "Company copy\n");
    write(
      "apps/store/index.html",
      '<!doctype html><title>store</title><script type="module" src="/main.js"></script>',
    );
    write("apps/store/main.js", "document.title = 'store';\n");
    write(
      "apps/store/src-server/handler.mjs",
      `import fs from "node:fs/promises";
export default async () => {
  try {
    const text = await fs.readFile("content/en.txt", "utf8");
    return new Response(text.trim());
  } catch (err) {
    return new Response(err.code ?? "ERR", { status: 500 });
  }
};
`,
    );
    write("amplify.jsonc", "{}\n");
    // Child-process builds: the invocation directory is the real cwd of a
    // real build command, and the suite's own process never moves.
    // A real installed layout for the child processes: the workspace
    // packages linked under the project's own node_modules.
    const packagesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
    );
    const scopeDir = path.join(root, "node_modules", "@aws-amplifygen3");
    fs.mkdirSync(scopeDir, { recursive: true });
    for (const [name, dir] of [
      ["adapter-vite", "vite"],
      ["adapter-nodejs", "nodejs"],
      ["deployment-manifest", "deployment-manifest"],
      ["nodejs-server-runtime", "nodejs-server-runtime"],
    ] as const) {
      fs.symlinkSync(path.join(packagesDir, dir), path.join(scopeDir, name));
    }
    write(
      "apps/store/vite.split.mjs",
      `import { amplify } from "@aws-amplifygen3/adapter-vite";
export default {
  logLevel: "error",
  plugins: [
    amplify({
      ssr: { include: ["apps/store/content/en.txt", "content/en.txt"] },
    }),
  ],
};
`,
    );
    const viteBin = path.join(
      path.dirname(createRequire(import.meta.url).resolve("vite/package.json")),
      "bin",
      "vite.js",
    );
    const buildFrom = (cwd: string, ssrBuild: boolean) => {
      execFileSync(
        process.execPath,
        [
          viteBin,
          "build",
          path.relative(cwd, appRoot) || ".",
          "--config",
          path.join(appRoot, "vite.split.mjs"),
          "--outDir",
          ssrBuild ? "dist/server" : "dist/client",
          ...(ssrBuild ? ["--ssr", "src-server/handler.mjs"] : []),
        ],
        { cwd, stdio: "pipe", timeout: 180_000 },
      );
    };

    // Renderer from the workspace, client refresh from the repository root.
    buildFrom(appRoot, true);
    buildFrom(root, false);
    let locale = await packagedComputeAnswer("/locale");
    expect(locale.body).toBe("Storefront copy");

    // Renderer from the repository root, client from the workspace.
    buildFrom(root, true);
    buildFrom(appRoot, false);
    locale = await packagedComputeAnswer("/locale");
    expect(locale.body).toBe("Company copy");
  }, 240_000);

  it("keeps an existing client file's exact route and policy through an SSR refresh", async () => {
    // `public/docs/catalog` (an extensionless client file) and a renderer
    // document `docs/catalog.html` are distinct, valid files. The document's
    // extensionless spelling is the client file's URL, and a refresh must
    // not trade the file's route or its configured policy for a clean-URL
    // rewrite.
    write("public/docs/catalog", "client catalog record");
    write("docs-src/catalog.html", "<main>catalog document</main>");
    write("vite.alias.mjs", "export default {};\n");
    const rules = [{ path: "/docs/catalog", cacheControl: "no-store" }];
    const renderer = (marker: string) =>
      write(
        "src-server/renderer.mjs",
        `import doc from "../docs-src/catalog.html?url&no-inline";\nexport const render = () => doc + "${marker}";\n`,
      );
    const ssr = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.alias.mjs"),
        base: "/shop/",
        appType: "mpa",
        plugins: [amplify({ headers: rules })],
        build: {
          ssr: "src-server/renderer.mjs",
          outDir: "dist/server",
          emitAssets: true,
          ssrEmitAssets: true,
          assetsInlineLimit: 0,
          copyPublicDir: false,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      });
    const client = () =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.alias.mjs"),
        base: "/shop/",
        appType: "mpa",
        plugins: [amplify({ headers: rules })],
        build: { outDir: "dist/client" },
      });
    const catalogRoute = () =>
      readManifest().routes.find(
        (route: { source: string }) => route.source === "^/shop/docs/catalog$",
      );

    renderer("one");
    await ssr();
    await client();
    expect(catalogRoute()).toMatchObject({
      target: { kind: "static", cacheControl: "no-store" },
    });

    // A code-only renderer change. The client file is not part of this
    // refresh and must come through untouched.
    renderer("two");
    await ssr();
    expect(catalogRoute()).toMatchObject({
      target: { kind: "static", cacheControl: "no-store" },
    });
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "static", "shop", "docs", "catalog"),
        "utf8",
      ),
    ).toBe("client catalog record");
  }, 240_000);

  it("regenerates clean URLs under the client's appType, not the renderer's", async () => {
    // A function-valued config can resolve different appTypes per
    // invocation. The client's appType sets the routing contract.
    write("alpha.html", "<!doctype html><title>Old document</title>");
    write("beta.html", "<!doctype html><title>New document</title>");
    write("vite.mixed.mjs", "export default {};\n");
    const renderer = (name: string) =>
      write(
        "src-server/renderer.mjs",
        `import doc from "../${name}.html?url&no-inline";\nexport { doc };\n`,
      );
    const ssr = (appType: "spa" | "mpa" | "custom") =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.mixed.mjs"),
        base: "/shop/",
        appType,
        plugins: [amplify()],
        build: {
          ssr: "src-server/renderer.mjs",
          outDir: "dist/server",
          emitAssets: true,
          ssrEmitAssets: true,
          assetsInlineLimit: 0,
          rollupOptions: {
            output: { assetFileNames: "docs/[name][extname]" },
          },
        },
      });
    const client = (appType: "spa" | "mpa" | "custom") =>
      build({
        root,
        logLevel: "error",
        configFile: path.join(root, "vite.mixed.mjs"),
        base: "/shop/",
        appType,
        plugins: [amplify()],
        build: { outDir: "dist/client" },
      });
    const sources = () =>
      readManifest().routes.map((route: { source: string }) => route.source);

    // A custom client never gains clean URLs, whatever the renderer says.
    renderer("alpha");
    await ssr("spa");
    await client("custom");
    expect(sources()).not.toContain("^/shop/docs/alpha$");
    renderer("beta");
    await ssr("spa");
    expect(sources()).toContain("^/shop/docs/beta\\.html$");
    expect(sources()).not.toContain("^/shop/docs/beta$");

    // An mpa client keeps its clean URLs even when the renderer's own
    // invocation resolves appType custom.
    fs.rmSync(path.join(root, ".amplify"), { recursive: true, force: true });
    renderer("alpha");
    await ssr("custom");
    await client("mpa");
    expect(sources()).toContain("^/shop/docs/alpha$");
    renderer("beta");
    await ssr("custom");
    expect(sources()).toContain("^/shop/docs/beta$");
    expect(sources()).not.toContain("^/shop/docs/alpha$");
  }, 240_000);
});

describe("amplify({ ssr }) dev streams handler HTML", () => {
  const devUrl = async (entry: string) => {
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [amplify({ ssr: { entry } })],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    return server.resolvedUrls!.local[0];
  };

  it("flushes a streamed shell immediately, with the vite client injected", async () => {
    const release = path.join(root, "release.txt");
    write(
      "src-server/stream.mjs",
      `import { existsSync } from "node:fs";
export default {
  fetch() {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("<html><head></head><body>SHELL"));
        const timer = setInterval(() => {
          if (existsSync(${JSON.stringify(release)})) {
            clearInterval(timer);
            controller.enqueue(encoder.encode(" REST</body></html>"));
            controller.close();
          }
        }, 50);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/html" } });
  },
};
`,
    );
    const url = await devUrl("src-server/stream.mjs");
    const response = await fetch(`${url}stream`);
    const reader = response.body!.getReader();
    let received = "";
    // The shell must arrive while the producer still holds the rest back.
    while (!received.includes("SHELL")) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      received += Buffer.from(value!).toString();
    }
    expect(received).toContain("/@vite/client");
    expect(received).not.toContain("REST");
    write("release.txt", "go");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += Buffer.from(value!).toString();
    }
    expect(received).toContain("SHELL REST</body>");
  }, 60_000);

  it("applies document-editing transform hooks to complete responses", async () => {
    write(
      "src-server/full.mjs",
      `export default {
  fetch() {
    return new Response("<html><head><title>Original</title></head><body><div id=\\"product\\">Widget</div></body></html>", {
      headers: { "content-type": "text/html" },
    });
  },
};
`,
    );
    const editor = {
      name: "edit-html",
      transformIndexHtml(html: string) {
        return {
          html: html.replace("Original", "Transformed"),
          tags: [
            {
              tag: "script",
              attrs: { id: "startup" },
              injectTo: "body" as const,
            },
          ],
        };
      },
    };
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [amplify({ ssr: { entry: "src-server/full.mjs" } }), editor],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    const html = await (await fetch(`${url}page`)).text();
    // Hooks that edit markup apply, and body-targeted tags land in the body,
    // as with native SSR's transformIndexHtml call.
    expect(html).toContain("<title>Transformed</title>");
    expect(html).toContain("/@vite/client");
    const startupAt = html.indexOf('id="startup"');
    const productAt = html.indexOf('id="product"');
    const bodyCloseAt = html.indexOf("</body>");
    expect(productAt).toBeGreaterThan(-1);
    expect(startupAt).toBeGreaterThan(productAt);
    expect(startupAt).toBeLessThan(bodyCloseAt);
  }, 60_000);

  it("takes the full transform for a quoted charset parameter", async () => {
    write(
      "src-server/quoted.mjs",
      `export default {
  fetch() {
    return new Response("<html><head><title>Original</title></head><body><div id=\\"product\\">Widget</div></body></html>", {
      headers: { "content-type": 'text/html; charset="UTF-8"' },
    });
  },
};
`,
    );
    const editor = {
      name: "edit-html-quoted",
      transformIndexHtml(html: string) {
        return {
          html: html.replace("Original", "Transformed"),
          tags: [
            {
              tag: "script",
              attrs: { id: "startup" },
              injectTo: "body" as const,
            },
          ],
        };
      },
    };
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [
            amplify({ ssr: { entry: "src-server/quoted.mjs" } }),
            editor,
          ],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    const html = await (await fetch(`${url}page`)).text();
    expect(html).toContain("<title>Transformed</title>");
    const startupAt = html.indexOf('id="startup"');
    expect(startupAt).toBeGreaterThan(html.indexOf('id="product"'));
    expect(startupAt).toBeLessThan(html.indexOf("</body>"));
  }, 60_000);

  it("keeps prepend hooks ahead of the page's first inline scripts in a streamed document", async () => {
    const release = path.join(root, "release-prepend.txt");
    write(
      "src-server/stream-prepend.mjs",
      `import { existsSync } from "node:fs";
export default {
  fetch() {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('<html><head><script>globalThis.sawHead = typeof HEAD_VALUE;</script></head><body><script>globalThis.sawBody = typeof BODY_VALUE;</script><div>SHELL</div>'));
        const timer = setInterval(() => {
          if (existsSync(${JSON.stringify(release)})) {
            clearInterval(timer);
            controller.enqueue(encoder.encode("</body></html>"));
            controller.close();
          }
        }, 50);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/html" } });
  },
};
`,
    );
    const installer = {
      name: "install-page-config",
      transformIndexHtml() {
        return [
          {
            tag: "script",
            children: "var HEAD_VALUE = 1;",
            injectTo: "head-prepend" as const,
          },
          {
            tag: "script",
            children: "var BODY_VALUE = 1;",
            injectTo: "body-prepend" as const,
          },
        ];
      },
    };
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [
            amplify({ ssr: { entry: "src-server/stream-prepend.mjs" } }),
            installer,
          ],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    const response = await fetch(`${url}stream`);
    const reader = response.body!.getReader();
    let received = "";
    while (!received.includes("SHELL")) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      received += Buffer.from(value!).toString();
    }
    write("release-prepend.txt", "go");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += Buffer.from(value!).toString();
    }
    // The installed values precede the page's own first scripts in each
    // section, so those scripts see them. This matches the complete-document
    // transform and native SSR.
    expect(received.indexOf("var HEAD_VALUE")).toBeLessThan(
      received.indexOf("sawHead"),
    );
    expect(received.indexOf("var BODY_VALUE")).toBeLessThan(
      received.indexOf("sawBody"),
    );
    expect(received.indexOf("var BODY_VALUE")).toBeGreaterThan(
      received.indexOf("<body>"),
    );
  }, 60_000);

  it("keeps body-targeted tags at body end in a streamed document", async () => {
    const release = path.join(root, "release-body.txt");
    write(
      "src-server/stream-body.mjs",
      `import { existsSync } from "node:fs";
export default {
  fetch() {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("<html><head></head><body><div id=\\"product\\">SHELL</div>"));
        const timer = setInterval(() => {
          if (existsSync(${JSON.stringify(release)})) {
            clearInterval(timer);
            controller.enqueue(encoder.encode("<p>REST</p></body></html>"));
            controller.close();
          }
        }, 50);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/html" } });
  },
};
`,
    );
    const editor = {
      name: "edit-html-stream",
      transformIndexHtml() {
        return [
          {
            tag: "script",
            attrs: { id: "startup" },
            injectTo: "body" as const,
          },
        ];
      },
    };
    const server = await withoutVitest(() =>
      createServer(
        config({
          plugins: [
            amplify({ ssr: { entry: "src-server/stream-body.mjs" } }),
            editor,
          ],
          server: { port: 0 },
        }),
      ),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    const response = await fetch(`${url}stream`);
    const reader = response.body!.getReader();
    let received = "";
    // The shell still flushes while the producer holds the rest back …
    while (!received.includes("SHELL")) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      received += Buffer.from(value!).toString();
    }
    expect(received).not.toContain('id="startup"');
    write("release-body.txt", "go");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += Buffer.from(value!).toString();
    }
    // … and the body-targeted tag lands at body end, after the streamed
    // content, not in the head.
    const startupAt = received.indexOf('id="startup"');
    expect(startupAt).toBeGreaterThan(received.indexOf("REST"));
    expect(startupAt).toBeLessThan(received.indexOf("</body>"));
  }, 60_000);

  it("passes a declared non-UTF-8 charset through byte-for-byte", async () => {
    write(
      "src-server/latin.mjs",
      `const bytes = Uint8Array.from([
  ...new TextEncoder().encode("<html><head><title>caf"),
  0xe9,
  ...new TextEncoder().encode("</title></head><body></body></html>"),
]);
export default {
  fetch() {
    return new Response(bytes, {
      headers: { "content-type": "text/html; charset=windows-1252" },
    });
  },
};
`,
    );
    const url = await devUrl("src-server/latin.mjs");
    const response = await fetch(`${url}page`);
    const body = Buffer.from(await response.arrayBuffer());
    // café's é stays the single Windows-1252 byte. A UTF-8 re-encode would
    // turn it into 0xC3 0xA9 or a replacement character.
    expect(body.includes(Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toBe(true);
    expect(body.toString("latin1")).toContain("/@vite/client");
  }, 60_000);

  it("releases the handler's stream when the client disconnects mid-body", async () => {
    const marker = path.join(root, "cancelled.txt");
    write(
      "src-server/hang.mjs",
      `import { writeFileSync } from "node:fs";
export default {
  fetch() {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<html><head></head><body>hold"));
      },
      cancel() {
        writeFileSync(${JSON.stringify(marker)}, "cancelled");
      },
    });
    return new Response(stream, { headers: { "content-type": "text/html" } });
  },
};
`,
    );
    const url = await devUrl("src-server/hang.mjs");
    const controller = new AbortController();
    const response = await fetch(`${url}hang`, { signal: controller.signal });
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    expect(await pollFor(() => fs.existsSync(marker), 5_000)).toBe(true);
  }, 60_000);
});

describe("worker files keep their hashed-name caching", () => {
  beforeEach(() => {
    write("amplify.jsonc", "{}\n");
    write("src/worker.js", 'self.onmessage = () => self.postMessage("one");\n');
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
  });

  const cacheControlOf = (url: string): string => {
    const route = readManifest().routes.find((rule: { source: string }) =>
      new RegExp(rule.source).test(url),
    );
    expect(route).toBeDefined();
    return route.target.cacheControl as string;
  };
  const workerUrl = () => {
    const file = fs
      .readdirSync(path.join(root, "dist", "assets"))
      .find((name) => name.startsWith("worker") && name.endsWith(".js"));
    expect(file).toBeDefined();
    return `/assets/${file}`;
  };

  it("serves a hashed worker immutable, before and after a byte change, in both formats", async () => {
    // The default (iife) and module formats bundle through the same inner
    // build, and the recorded template is format-agnostic.
    for (const worker of [undefined, { format: "es" as const }]) {
      write(
        "src/worker.js",
        'self.onmessage = () => self.postMessage("one");\n',
      );
      await build(config({ worker }));
      const first = workerUrl();
      expect(cacheControlOf(first)).toContain("immutable");

      write(
        "src/worker.js",
        'self.onmessage = () => self.postMessage("two");\n',
      );
      await build(config({ worker }));
      const second = workerUrl();
      // The hash moved with the bytes, and the new name is immutable too.
      expect(second).not.toBe(first);
      expect(cacheControlOf(second)).toContain("immutable");
    }
  }, 240_000);

  it("serves data files only the worker imports immutable, naming callbacks included", async () => {
    write("src/rates.csv", "price\n10\n");
    write(
      "src/job.js",
      'import rates from "./rates.csv?url";\nself.onmessage = () => self.postMessage(rates);\n',
    );
    write(
      "src/main.js",
      'import JobWorker from "./job.js?worker";\nnew JobWorker().postMessage("rates");\n',
    );
    await build(
      config({
        build: { assetsInlineLimit: 0 },
        worker: {
          format: "es",
          rollupOptions: {
            output: {
              assetFileNames: () => "job-data/[name].[hash:12][extname]",
            },
          },
        },
      }),
    );
    const file = fs
      .readdirSync(path.join(root, "dist", "job-data"))
      .find((name) => name.endsWith(".csv"));
    expect(file).toBeDefined();
    expect(cacheControlOf(`/job-data/${file}`)).toContain("immutable");
  }, 120_000);

  it("never lends an inlined worker's template to an unrelated file", async () => {
    // The worker is inlined (its inner build emits nothing outward) while a
    // plugin ships a stable runtime-settings file whose name happens to fit
    // the worker template's shape.
    write(
      "src/main.js",
      'import InlineWorker from "./worker.js?worker&inline";\nnew InlineWorker().postMessage("start");\n',
    );
    const settings = {
      name: "runtime-settings",
      generateBundle() {
        (this as unknown as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "assets/settings.js",
          source: 'window.settings = "one";',
        });
      },
    };
    await build(
      config({
        plugins: [settings, amplify()],
        worker: {
          format: "es",
          rollupOptions: { output: { entryFileNames: "assets/[hash:8].js" } },
        },
      }),
    );
    expect(cacheControlOf("/assets/settings.js")).not.toContain("immutable");

    // The same holds for the default worker template against a fixed name
    // that fits its shape.
    const snapshot = {
      name: "worker-snapshot",
      generateBundle() {
        (this as unknown as { emitFile(file: object): void }).emitFile({
          type: "asset",
          fileName: "assets/worker-snapshot.js",
          source: "export const snapshot = true;",
        });
      },
    };
    await build(
      config({ plugins: [snapshot, amplify()], worker: { format: "es" } }),
    );
    expect(cacheControlOf("/assets/worker-snapshot.js")).not.toContain(
      "immutable",
    );
  }, 180_000);

  it("keeps a deliberately fixed worker URL revalidating", async () => {
    await build(
      config({
        worker: {
          format: "es",
          rollupOptions: {
            output: { entryFileNames: "assets/worker-pinned.js" },
          },
        },
      }),
    );
    expect(cacheControlOf("/assets/worker-pinned.js")).not.toContain(
      "immutable",
    );
  }, 120_000);

  it("honors a custom hash length in the worker template", async () => {
    await build(
      config({
        worker: {
          format: "es",
          rollupOptions: {
            output: { entryFileNames: "assets/[name]-[hash:12].js" },
          },
        },
      }),
    );
    expect(cacheControlOf(workerUrl())).toContain("immutable");
  }, 120_000);
});

describe("event streams through the local forwarders", () => {
  const SSE_SOURCE = `import * as http from "node:http";
const subscribers = new Set();
const server = http.createServer((req, res) => {
  const url = req.url ?? "/";
  if (url.startsWith("/api/subscribe")) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.flushHeaders();
    subscribers.add(res);
    req.on("close", () => subscribers.delete(res));
    return;
  }
  if (url.startsWith("/api/send")) {
    for (const open of subscribers) open.write("data: tick\\n\\n");
    res.end("sent " + subscribers.size);
    return;
  }
  if (url.startsWith("/api/drop")) {
    res.end("dropping " + subscribers.size);
    for (const open of subscribers) open.destroy();
    subscribers.clear();
    return;
  }
  if (url.startsWith("/api/count")) {
    res.end(String(subscribers.size));
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(process.env.PORT, process.env.HOST);
`;

  /**
   * The event-stream transport contract: flushed headers open the
   * subscription before any event exists, an upstream drop reaches the
   * subscriber immediately (so a browser retries at its interval instead of
   * idling on a silent socket), and a subscriber who leaves releases the
   * upstream connection.
   */
  const streamContract = async (origin: string) => {
    const subscription = await fetch(`${origin}/api/subscribe`);
    expect(subscription.status).toBe(200);
    expect(subscription.headers.get("content-type")).toContain(
      "text/event-stream",
    );
    const reader = subscription.body!.getReader();
    const sent = await (await fetch(`${origin}/api/send`)).text();
    expect(sent).toBe("sent 1");
    const first = await reader.read();
    expect(Buffer.from(first.value!).toString()).toContain("tick");

    const dropped = await (await fetch(`${origin}/api/drop`)).text();
    expect(dropped).toContain("dropping 1");
    const end = await Promise.race([
      reader.read().then(
        (result) => (result.done ? "ended" : "data"),
        () => "ended",
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("silent"), 8_000),
      ),
    ]);
    expect(end).toBe("ended");

    const leaver = new AbortController();
    const again = await fetch(`${origin}/api/subscribe`, {
      signal: leaver.signal,
    });
    expect(again.status).toBe(200);
    leaver.abort();
    expect(
      await pollFor(async () => {
        const count = await (await fetch(`${origin}/api/count`)).text();
        return count === "0";
      }, 10_000),
    ).toBe(true);
  };

  beforeEach(() => {
    write("server.mjs", SSE_SOURCE);
  });

  it("holds the contract through vite dev", async () => {
    const server = await withoutVitest(() =>
      createServer(config({ server: { port: 0 } })),
    );
    running.push(server);
    await server.listen();
    const url = server.resolvedUrls!.local[0].replace(/\/$/, "");
    await streamContract(url);
  }, 120_000);

  it("holds the contract through vite preview", async () => {
    await build(config());
    const server = await withoutVitest(() =>
      preview(config({ preview: { port: 0 } })),
    );
    running.push(server);
    const url = server.resolvedUrls!.local[0].replace(/\/$/, "");
    await streamContract(url);
  }, 120_000);

  it("holds the contract through the packaged multiplexed compute", async () => {
    write(
      "src-server/page.mjs",
      'export default () => new Response("page", { headers: { "content-type": "text/html" } });\n',
    );
    await build(config({ plugins: [amplify({ ssr: true })] }));
    await build(
      config({
        plugins: [amplify({ ssr: true })],
        build: {
          ssr: "src-server/page.mjs",
          outDir: "dist/server",
          rollupOptions: { output: { entryFileNames: "page.mjs" } },
        },
      }),
    );
    const [name, compute] = Object.entries(readManifest().compute)[0] as [
      string,
      { directory: string; entrypoint: string },
    ];
    const cwd = path.join(root, ".amplify", compute.directory);
    const port = await allocatePort();
    const quiet = { info() {}, warn() {} };
    const child = await runDeclaredServer(
      root,
      { name, entrypoint: compute.entrypoint, routes: ["(packaged)"] },
      port,
      quiet,
      {
        entrypointOverride: path.join(cwd, compute.entrypoint),
        cwd,
        env: {
          AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`,
          AMPLIFY_APP_NAME: "local",
          AMPLIFY_ENVIRONMENT_NAME: "local",
          AMPLIFY_DEPLOYMENT_ID: "local",
        },
        omitEnv: ["VITEST", "VITEST_POOL_ID", "JEST_WORKER_ID"],
      },
    );
    try {
      // The multiplexed API child binds on its own schedule. The proxy holds
      // early requests, so the contract can start right away.
      await streamContract(`http://127.0.0.1:${port}`);
      const page = await fetch(`http://127.0.0.1:${port}/`);
      expect(await page.text()).toBe("page");
    } finally {
      await child.stop();
    }
  }, 180_000);
});
