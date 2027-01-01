/**
 * Builds the same minimal app against each supported Vite major, installed
 * from the npm registry, asserts each emitted deployment, and compares the
 * manifests across majors with hashes masked. Needs network access and runs only
 * with TEST_INTEGRATION=true.
 */
import { execSync, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, describe, expect, it } from "vitest";

const PACKAGE_ROOT = path.resolve(__dirname, "../..");
// The packaging dependency must come from the workspace too: the registry
// release may trail the subpath exports this adapter consumes.
const NODEJS_ROOT = path.resolve(__dirname, "../../../nodejs");
const MAJORS = ["6", "7", "8"];

const tempDirs: string[] = [];
const manifests = new Map<string, { routes: { source: string }[] }>();
const roots = new Map<string, string>();

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function scaffold(viteMajor: string): string {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), `adapter-vite-integration-${viteMajor}-`),
  );
  tempDirs.push(root);
  const write = (relativePath: string, content: string) => {
    const absolute = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  };
  write(
    "package.json",
    JSON.stringify({
      name: `vite-${viteMajor}-app`,
      private: true,
      type: "module",
    }),
  );
  write(
    "index.html",
    '<!doctype html><html><head><script type="module" src="/src/main.js"></script></head><body>HOME</body></html>',
  );
  write(
    "src/main.js",
    'import "./style.css";\nimport InlineWorker from "./inline-worker.js?worker&inline";\nnew InlineWorker().postMessage("start");\nnew Worker(new URL("./worker.js", import.meta.url), { type: "module" });\nconsole.log("app");\n',
  );
  write("src/worker.js", 'self.onmessage = () => self.postMessage("pong");\n');
  write(
    "src/inline-worker.js",
    'self.onmessage = () => self.postMessage("inline");\n',
  );
  write("src/style.css", "body{color:teal}\n");
  write("public/robots.txt", "User-agent: *\n");
  // The companion plugin sets up three Rollup-only hazards: an async
  // closeBundle racing the deployment copy, an emitted asset whose explicit
  // fileName merely fits the hash template's shape, and a fixed-name alias
  // sharing the bytes of a genuinely hashed asset.
  write(
    "vite.config.mjs",
    `import * as fs from "node:fs";
import amplify from "@aws-amplifygen3/adapter-vite";
const companion = {
  name: "companion",
  enforce: "post",
  buildStart() {
    this.emitFile({
      type: "asset",
      name: "version.txt",
      fileName: "assets/version-latest.txt",
      source: "v1",
    });
    this.emitFile({
      type: "asset",
      fileName: "assets/settings.js",
      source: "window.settings = 'v1'",
    });
    const catalog = { type: "asset", name: "catalog.txt", source: "catalog-v1" };
    this.emitFile(catalog);
    this.emitFile({ ...catalog, fileName: "assets/catalog-snapshot.txt" });
  },
  async closeBundle() {
    await new Promise((resolve) => setTimeout(resolve, 300));
    fs.writeFileSync(new URL("./dist/sw.js", import.meta.url), "self.skipWaiting()");
  },
};
export default { worker: { format: "es" }, plugins: [companion, amplify()] };
`,
  );
  // A second output applies the hash template again. Counting template
  // applications across the whole build, instead of per output, would mistake
  // those extra applications for the alias being hashed.
  write(
    "vite.config.multi.mjs",
    `import base from "./vite.config.mjs";
export default {
  ...base,
  build: { rollupOptions: { output: [{}, { entryFileNames: "second/[name]-[hash].js" }] } },
};
`,
  );
  execSync(
    `npm install --no-audit --no-fund --save-dev vite@${viteMajor} ${PACKAGE_ROOT} ${NODEJS_ROOT}`,
    { cwd: root, timeout: 300_000, stdio: "pipe" },
  );
  execSync("npx vite build", { cwd: root, timeout: 180_000, stdio: "pipe" });
  roots.set(viteMajor, root);
  return root;
}

describe.runIf(process.env.TEST_INTEGRATION === "true")(
  "supported vite majors",
  () => {
    for (const major of MAJORS) {
      it(`vite ${major} emits the expected static deployment`, () => {
        const root = scaffold(major);
        const manifest = JSON.parse(
          fs.readFileSync(
            path.join(root, ".amplify", "deployment-manifest.json"),
            "utf8",
          ),
        );
        manifests.set(major, manifest);

        expect(manifest.version).toBe(1);
        expect(manifest.compute).toEqual({});
        expect(manifest.staticAssets).toBe("static");
        expect(manifest.routes.at(-1)).toEqual({
          source: "^/.*$",
          methods: ["GET", "HEAD"],
          target: { kind: "rewrite", targetUri: "/index.html" },
          condition: {
            or: [
              {
                operationType: "Header",
                key: "Accept",
                operation: "Missing",
                value: "",
              },
              {
                operationType: "Header",
                key: "Accept",
                operation: "Eq",
                value: "",
              },
              {
                operationType: "Header",
                key: "Accept",
                operation: "Contains",
                value: "text/html",
              },
              {
                operationType: "Header",
                key: "Accept",
                operation: "Contains",
                value: "*/*",
              },
            ],
          },
        });
        const immutableRoutes = manifest.routes.filter(
          (route: { source: string; target: { cacheControl?: string } }) =>
            route.source.startsWith("^/assets/") &&
            route.target.cacheControl?.includes("immutable"),
        );
        expect(immutableRoutes.length).toBeGreaterThan(0);
        expect(manifest.routes).toContainEqual({
          source: "^/robots\\.txt$",
          target: {
            kind: "static",
            cacheControl: "public, max-age=0, s-maxage=3600",
          },
        });
        expect(
          fs.existsSync(path.join(root, ".amplify", "static", "index.html")),
        ).toBe(true);

        // The companion plugin's async closeBundle finishes before the copy.
        expect(
          fs.existsSync(path.join(root, ".amplify", "static", "sw.js")),
        ).toBe(true);
        expect(manifest.routes.map((route) => route.source)).toContain(
          "^/sw\\.js$",
        );
        // The explicit `version-latest.txt` name only fits the hash template's
        // shape. Its mutable tag never earns the immutable policy.
        const cacheControlOf = (source: string) => {
          const route = manifest.routes.find(
            (candidate) => candidate.source === source,
          ) as { target: { cacheControl?: string } } | undefined;
          expect(route, source).toBeTruthy();
          return route!.target.cacheControl ?? "";
        };
        expect(cacheControlOf("^/assets/version-latest\\.txt$")).not.toContain(
          "immutable",
        );
        // The fixed-name alias shares the hashed catalog's identity. The
        // alias's fixed name must not promise a year of immutability.
        expect(
          cacheControlOf("^/assets/catalog-snapshot\\.txt$"),
        ).not.toContain("immutable");
        // The worker is re-emitted from an inner build. On every major, the
        // recorded worker template is the evidence that its name is
        // content-hashed.
        const workerFile = fs
          .readdirSync(path.join(root, ".amplify", "static", "assets"))
          .find((name) => name.startsWith("worker") && name.endsWith(".js"));
        expect(workerFile).toBeDefined();
        const workerRoute = manifest.routes.find((route) =>
          new RegExp(route.source).test(`/assets/${workerFile}`),
        ) as { target: { cacheControl?: string } } | undefined;
        expect(workerRoute?.target.cacheControl).toContain("immutable");
        // The inlined worker's inner build emits nothing to the outer bundle.
        // Its naming must never lend a stable runtime file a year of
        // immutability.
        expect(cacheControlOf("^/assets/settings\\.js$")).not.toContain(
          "immutable",
        );
        // For the hashed catalog, Rolldown's per-file immutable flags tell the
        // two spellings apart. Rollup cannot, so both spellings conservatively
        // revalidate there. Each result is the intended policy for its engine.
        const hashedCatalog = manifest.routes.find((route) =>
          /^\^\/assets\/catalog-(?!snapshot)[A-Za-z0-9_-]+\\\.txt\$$/.test(
            route.source,
          ),
        ) as { target: { cacheControl?: string } } | undefined;
        expect(hashedCatalog).toBeTruthy();
        if (major === "8") {
          expect(hashedCatalog!.target.cacheControl).toContain("immutable");
        } else {
          expect(hashedCatalog!.target.cacheControl).not.toContain("immutable");
        }
        // Ordinary fingerprinted CSS keeps immutable caching on every major,
        // including Rollup majors where Vite names CSS with an internal
        // marker it strips before writeBundle.
        const cssRoute = manifest.routes.find(
          (route) =>
            route.source.startsWith("^/assets/") &&
            route.source.endsWith("\\.css$"),
        ) as { target: { cacheControl?: string } } | undefined;
        expect(cssRoute).toBeTruthy();
        expect(cssRoute!.target.cacheControl).toContain("immutable");
      }, 600_000);
    }

    it("emits the same route shape on every major", () => {
      const shape = (major: string) => {
        const masked = manifests.get(major)!.routes.map((route) => {
          const entry = {
            ...route,
            source: route.source.replace(/[A-Za-z0-9_-]{8,}/g, "HASH"),
          } as { source: string; target?: { cacheControl?: string } };
          // The hashed catalog's policy legitimately differs by bundler
          // engine (asserted per major above). Everything else must agree.
          if (route.source.startsWith("^/assets/catalog-")) {
            entry.target = { ...entry.target, cacheControl: "PER-ENGINE" };
          }
          return entry;
        });
        // Masking collapses hashed names whose unmasked sort order differs by
        // engine. Order among the exact hashed-asset routes does not matter
        // (same set, same policies), so compare them sorted.
        const exact = masked.filter((route) =>
          route.source.startsWith("^/assets/HASH"),
        );
        const rest = masked.filter(
          (route) => !route.source.startsWith("^/assets/HASH"),
        );
        exact.sort((a, b) =>
          JSON.stringify(a).localeCompare(JSON.stringify(b)),
        );
        return JSON.stringify([...exact, ...rest]);
      };
      expect(manifests.size).toBe(MAJORS.length);
      for (const major of MAJORS.slice(1)) {
        expect(shape(major)).toBe(shape(MAJORS[0]));
      }
    });

    for (const major of MAJORS) {
      it(`vite ${major} never marks the alias immutable across multiple outputs`, () => {
        const root = roots.get(major)!;
        execSync("npx vite build --config vite.config.multi.mjs", {
          cwd: root,
          timeout: 180_000,
          stdio: "pipe",
        });
        const manifest = JSON.parse(
          fs.readFileSync(
            path.join(root, ".amplify", "deployment-manifest.json"),
            "utf8",
          ),
        ) as {
          routes: { source: string; target: { cacheControl?: string } }[];
        };
        const snapshot = manifest.routes.find(
          (route) => route.source === "^/assets/catalog-snapshot\\.txt$",
        );
        expect(snapshot).toBeTruthy();
        expect(snapshot!.target.cacheControl).not.toContain("immutable");
        const css = manifest.routes.find(
          (route) =>
            route.source.startsWith("^/assets/") &&
            route.source.endsWith("\\.css$"),
        );
        expect(css!.target.cacheControl).toContain("immutable");
      }, 600_000);
    }

    for (const major of ["6", "7"]) {
      it(`vite ${major} finishes a manifest from two concurrent CLI builds`, async () => {
        const root = roots.get(major)!;
        const write = (relativePath: string, content: string) => {
          const absolute = path.join(root, relativePath);
          fs.mkdirSync(path.dirname(absolute), { recursive: true });
          fs.writeFileSync(absolute, content);
        };
        write(
          "amplify.jsonc",
          '{ "servers": { "web": { "entrypoint": "dist/server/web.mjs", "routes": ["/papi"] } } }',
        );
        write(
          "src-server/web.mjs",
          'import * as http from "node:http";\nhttp.createServer((req, res) => res.end("web")).listen(process.env.PORT);\n',
        );
        // The server build waits until `.amplify/static` appears, so it
        // finishes while the client build is still copying a large static
        // tree. That interleaving must not leave a pending manifest behind.
        for (let i = 0; i < 200; i++) {
          write(`public/bulk/p${i}.html`, `<html><body>${i}</body></html>`);
        }
        write(
          "vite.config.pclient.mjs",
          'import amplify from "@aws-amplifygen3/adapter-vite";\nexport default { plugins: [amplify()], build: { outDir: "dist/client" } };\n',
        );
        write(
          "vite.config.pssr.mjs",
          `import * as fs from "node:fs";
import amplify from "@aws-amplifygen3/adapter-vite";
const waitForStatic = {
  name: "wait-for-static",
  async generateBundle() {
    const deadline = Date.now() + 60_000;
    while (!fs.existsSync(new URL("./.amplify/static", import.meta.url)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  },
};
export default {
  plugins: [waitForStatic, amplify()],
  build: {
    ssr: "src-server/web.mjs",
    outDir: "dist/server",
    rollupOptions: { output: { entryFileNames: "web.mjs" } },
  },
};
`,
        );
        fs.rmSync(path.join(root, ".amplify"), {
          recursive: true,
          force: true,
        });
        const run = (configFile: string) =>
          new Promise<void>((resolve, reject) => {
            // Each process gets its own temp directory, the way task runners
            // isolate parallel scripts. The emit lock must not depend on a
            // shared os.tmpdir().
            const tmpDir = fs.mkdtempSync(
              path.join(os.tmpdir(), `vite-task-${configFile.length}-`),
            );
            const child = spawn(
              "npx",
              ["vite", "build", "--config", configFile],
              {
                cwd: root,
                stdio: ["ignore", "pipe", "pipe"],
                env: {
                  ...process.env,
                  TMPDIR: tmpDir,
                  TMP: tmpDir,
                  TEMP: tmpDir,
                },
                // npx is npx.cmd on Windows, which only a shell resolves.
                shell: process.platform === "win32",
              },
            );
            let output = "";
            child.stdout.on("data", (data) => (output += data));
            child.stderr.on("data", (data) => (output += data));
            child.on("exit", (code) =>
              code === 0
                ? resolve()
                : reject(new Error(`${configFile} exited ${code}\n${output}`)),
            );
          });
        await Promise.all([
          run("vite.config.pclient.mjs"),
          run("vite.config.pssr.mjs"),
        ]);

        const manifestPath = path.join(
          root,
          ".amplify",
          "deployment-manifest.json",
        );
        expect(fs.existsSync(manifestPath)).toBe(true);
        expect(
          fs.existsSync(
            path.join(root, ".amplify", "deployment-manifest.pending.json"),
          ),
        ).toBe(false);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
          routes: { source: string }[];
          compute: Record<string, unknown>;
        };
        expect(manifest.compute.web).toBeTruthy();
        expect(manifest.routes[0].source).toBe("^/papi(?:/.*)?$");
      }, 600_000);
    }
  },
);
