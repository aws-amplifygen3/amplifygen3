import { parseAst } from "vite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { build, createBuilder, type InlineConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { amplify } from "../src/plugin.js";
import { liveFileUrlReferences } from "../src/ref-liveness.js";
import { engineShakingFor } from "../src/ref-liveness.js";

const acceptsHtml = {
  or: [
    { operationType: "Header", key: "Accept", operation: "Missing", value: "" },
    { operationType: "Header", key: "Accept", operation: "Eq", value: "" },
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
};

let root: string;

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

function config(overrides: InlineConfig = {}): InlineConfig {
  return {
    root,
    logLevel: "error",
    configFile: false,
    plugins: [amplify()],
    ...overrides,
  };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-plugin-"));
  write(
    "index.html",
    '<!doctype html><html><head><script type="module" src="/src/main.js"></script></head><body>home</body></html>',
  );
  write("src/main.js", 'import "./style.css";\nconsole.log("app");\n');
  write("src/style.css", "body{color:teal}\n");
  write("public/robots.txt", "User-agent: *\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("file URL reference reachability", () => {
  const LIVE = "import.meta.ROLLUP_FILE_URL_liveRef";
  const DEAD = "import.meta.ROLLUP_FILE_URL_deadRef";
  const judge = (code: string, renderedExports: string[] = ["current"]) => {
    const verdict = liveFileUrlReferences(
      code,
      renderedExports,
      true,
      parseAst,
    );
    if (verdict === "all") throw new Error("expected a parsed verdict");
    return verdict;
  };

  it("keeps an initializer the engine cannot drop", () => {
    // The registration call executes even though its result binding is never
    // read.
    const verdict = judge(
      "const register=(key,url)=>{globalThis.activeGuide=url;return key};" +
        `const registration=register("active",${LIVE});` +
        "export const current=globalThis.activeGuide;" +
        `export const previous=${DEAD}`,
    );
    expect(verdict.has("liveRef")).toBe(true);
    expect(verdict.has("deadRef")).toBe(false);
  });

  it("drops annotated-pure calls and bare URL constructions", () => {
    const verdict = judge(
      `export const current=${LIVE};` +
        `const a=/* @__PURE__ */ globalThis.lookup(${DEAD});` +
        `const b=new URL(${DEAD}, import.meta.url);`,
    );
    expect(verdict.has("liveRef")).toBe(true);
    expect(verdict.has("deadRef")).toBe(false);
  });

  it("scopes shadowing parameters, catches and locals", () => {
    // A parameter named like the discarded top-level binding is its own
    // variable, so using it never revives the outer one.
    for (const code of [
      `const unused=${DEAD};function pick(unused){return unused}export const current=pick(${LIVE});export {unused as previous}`,
      `const prior=${DEAD};function read(){try{return ${LIVE}}catch(prior){return String(prior)}}export const current=read()`,
      `const prior=${DEAD};const pick=({prior})=>prior;export const current=pick({prior:${LIVE}})`,
      `const unused=${DEAD};export function read(){const unused=${LIVE};return unused}export const current=read();export {unused as previous}`,
      `const unused=${DEAD};const choose=(unused)=>unused;export const current=choose(${LIVE});export {unused as previous}`,
    ]) {
      const verdict = judge(code);
      expect(verdict.has("liveRef")).toBe(true);
      expect(verdict.has("deadRef")).toBe(false);
    }
  });

  it("judges object properties and destructured halves individually", () => {
    // The engine tree-shakes below binding granularity.
    for (const code of [
      `const catalog={current:${LIVE},previous:${DEAD}};export const current=catalog.current`,
      `const {active:current,arch:previous}={active:${LIVE},arch:${DEAD}};export {current,previous}`,
      `const [current, previous]=[${LIVE},${DEAD}];export {current,previous}`,
    ]) {
      const verdict = judge(code);
      expect(verdict.has("liveRef")).toBe(true);
      expect(verdict.has("deadRef")).toBe(false);
    }
  });

  it("folds import.meta.env branches a render-time define leaves behind", () => {
    for (const code of [
      `export const current=import.meta.env.DEV?${DEAD}:${LIVE}`,
      `export const current=${LIVE};if(import.meta.env.DEV){globalThis.futureGuide=${DEAD}}`,
      `const builtin=()=>${LIVE};const archive=()=>${DEAD};const chosen=import.meta.env.DEV?archive:builtin;export const current=chosen()`,
    ]) {
      const verdict = judge(code);
      expect(verdict.has("liveRef")).toBe(true);
      expect(verdict.has("deadRef")).toBe(false);
    }
  });

  it("resolves scope through blocks, loops and parameter defaults", () => {
    // A block-scoped or loop-scoped local shadows only within its block, and
    // a destructured parameter default reads the outer binding.
    for (const code of [
      `const chosen=${LIVE};function pick(){if(globalThis.optionalGuide){const chosen=globalThis.optionalGuide;return chosen}return chosen}export const current=pick();export const previous=${DEAD}`,
      `const link=${LIVE};function pick(){for(const link of []){console.info(link)}return link}export const current=pick();export const previous=${DEAD}`,
      `const link=${LIVE};function pick({url=link}={}){return url}export const current=pick();export const previous=${DEAD}`,
      `const link=${LIVE};function pick({a:{url=link}}){return url}export const current=pick({a:{}});export const previous=${DEAD}`,
      `const live=${LIVE};const old=${DEAD};const make=()=>()=>live;export const current=make()();export {old as previous}`,
    ]) {
      const verdict = judge(code);
      expect(verdict.has("liveRef")).toBe(true);
      expect(verdict.has("deadRef")).toBe(false);
    }
  });

  it("follows the engine's granularity for rests, spreads and literal keys", () => {
    // A bracketed constant key is a static read. A rest element forces the
    // engine to keep the whole initializer, halves and all.
    const bracket = judge(
      `const catalog={current:${LIVE},old:${DEAD}};export const current=catalog["current"]`,
    );
    expect(bracket.has("liveRef")).toBe(true);
    expect(bracket.has("deadRef")).toBe(false);
    for (const code of [
      `const {previous,...catalog}={current:${LIVE},previous:${DEAD}};export const current=catalog.current;export {previous}`,
      `const [previous,...catalog]=[${DEAD},${LIVE}];export const current=catalog[0];export {previous}`,
      `const catalog={...{current:${LIVE},old:${DEAD}}};export const current=catalog.current`,
    ]) {
      const verdict = judge(code);
      expect(verdict.has("liveRef")).toBe(true);
      expect(verdict.has("deadRef")).toBe(true);
    }
  });

  it("treats executing accessors and inner impurity by their annotations", () => {
    // An accessed getter executes its body. A PURE-annotated call is
    // droppable with everything inside it.
    const getter = judge(
      `const catalog={get href(){globalThis.guide=${LIVE};return 1}};const registered=catalog.href;export const current=globalThis.guide;export const previous=${DEAD}`,
    );
    expect(getter.has("liveRef")).toBe(true);
    expect(getter.has("deadRef")).toBe(false);
    const setter = judge(
      `const called={set guide(u){globalThis.guide=u}};called.guide=${LIVE};export const current=globalThis.guide;export const previous=${DEAD}`,
    );
    expect(setter.has("liveRef")).toBe(true);
    expect(setter.has("deadRef")).toBe(false);
    const pureOuter = judge(
      `const register=(u)=>{globalThis.guide=u;return u};const id=x=>x;const unused=/* @__PURE__ */id(register(${LIVE}));export const current=globalThis.guide;export const previous=${DEAD}`,
    );
    expect(pureOuter.has("liveRef")).toBe(false);
    expect(pureOuter.has("deadRef")).toBe(false);
  });

  it("follows each engine era's own shaking", () => {
    // Each Rolldown release line has its own shaking behavior. Rolldown
    // before 1.2 splits rest-extracted halves and ignores pure annotations,
    // the 1.2 line keeps whole object literals, and 1.5 and later match
    // Rollup.
    const early = engineShakingFor("1.1.8");
    const mid = engineShakingFor("1.2.19");
    const late = engineShakingFor("1.6.0");
    const judgeWith = (
      code: string,
      engine: ReturnType<typeof engineShakingFor>,
    ) => {
      const verdict = liveFileUrlReferences(
        code,
        ["current"],
        true,
        parseAst,
        true,
        engine,
      );
      if (verdict === "all") throw new Error("expected a parsed verdict");
      return verdict;
    };
    const rest = `const {previous,...catalog}={current:${LIVE},previous:${DEAD}};export const current=catalog.current;export {previous}`;
    expect(judgeWith(rest, early).has("deadRef")).toBe(false);
    expect(judgeWith(rest, mid).has("deadRef")).toBe(true);
    expect(judgeWith(rest, late).has("deadRef")).toBe(true);
    const pure = `const register=(u)=>{globalThis.guide=u;return u};const id=x=>x;const unused=/* @__PURE__ */id(register(${LIVE}));export const current=globalThis.guide;export const previous=${DEAD}`;
    expect(judgeWith(pure, early).has("liveRef")).toBe(true);
    expect(judgeWith(pure, mid).has("liveRef")).toBe(true);
    expect(judgeWith(pure, late).has("liveRef")).toBe(false);
    const bracket = `const catalog={current:${LIVE},old:${DEAD}};export const current=catalog["current"]`;
    expect(judgeWith(bracket, mid).has("deadRef")).toBe(true);
    expect(judgeWith(bracket, late).has("deadRef")).toBe(false);
  });

  it("keeps URLs a class runs at definition time", () => {
    // A static block and a static field initializer execute when the class
    // is declared, on every engine era, but instance members do not.
    for (const code of [
      `class Edition{static{globalThis.editionUrl=${LIVE}}}export const current=globalThis.editionUrl;export const previous=${DEAD}`,
      `class Edition{static url=(globalThis.editionUrl=${LIVE})}export const current=globalThis.editionUrl;export const previous=${DEAD}`,
    ]) {
      for (const engine of [undefined, engineShakingFor("1.1.8")]) {
        const verdict = liveFileUrlReferences(
          code,
          ["current"],
          true,
          parseAst,
          true,
          engine ?? engineShakingFor(undefined),
        );
        if (verdict === "all") throw new Error("expected a parsed verdict");
        expect(verdict.has("liveRef")).toBe(true);
        expect(verdict.has("deadRef")).toBe(false);
      }
    }
    const inert = judge(
      `class E{constructor(){globalThis.x=${LIVE}}}export const current=1;export const previous=${DEAD}`,
    );
    expect(inert.has("liveRef")).toBe(false);
  });

  it("keeps a getter reached through an alias", () => {
    // `alias.read` runs info's getter, so the registration inside it executes
    // even though the alias is the only reader.
    const verdict = judge(
      `const info={get read(){globalThis.editionUrl=${LIVE};return 1}};const alias=info;const invoke=alias.read;export const current=globalThis.editionUrl;export const previous=${DEAD}`,
    );
    expect(verdict.has("liveRef")).toBe(true);
    expect(verdict.has("deadRef")).toBe(false);
  });

  it("exempts only the real global URL constructor", () => {
    // A local class shadowing URL may do anything in its constructor, so
    // `new URL(...)` of the local binding executes. The global stays
    // droppable.
    const local = judge(
      `class URL extends globalThis.URL{constructor(value,base){super(value,base??"http://a.invalid");if(base===undefined)globalThis.chosenGuide=this.pathname}}const unused=new URL(${LIVE});export const current=globalThis.chosenGuide;export const previous=${DEAD}`,
    );
    expect(local.has("liveRef")).toBe(true);
    expect(local.has("deadRef")).toBe(false);
    const globalForm = judge(
      `const unused=new URL(${LIVE});export const current=1;export const previous=${DEAD}`,
    );
    expect(globalForm.has("liveRef")).toBe(false);
  });

  it("prunes nullish fallbacks and constant switches", () => {
    for (const code of [
      `export const current=${LIVE};const discard=true??(globalThis.archived=${DEAD})`,
      `export const current=${LIVE};switch(0){case 1:globalThis.archived=${DEAD}}`,
    ]) {
      const verdict = judge(code);
      expect(verdict.has("liveRef")).toBe(true);
      expect(verdict.has("deadRef")).toBe(false);
    }
  });

  it("prunes branches off compile-time constants", () => {
    for (const code of [
      `export const current=${LIVE};if(false){globalThis.futureGuide=${DEAD}}`,
      `export const current=${LIVE};false && (globalThis.old=${DEAD})`,
      `export const current=false?${DEAD}:${LIVE}`,
      `const builtin=()=>${LIVE};const archive=()=>${DEAD};const chosen=false?archive:builtin;export const current=chosen()`,
      `export const current=${LIVE};const options={};if(false){options.previous=${DEAD}}`,
    ]) {
      const verdict = judge(code);
      expect(verdict.has("liveRef")).toBe(true);
      expect(verdict.has("deadRef")).toBe(false);
    }
  });
});

describe("amplify plugin through vite build", () => {
  it("emits a static-only deployment for the default spa app", async () => {
    await build(config());

    const manifest = readManifest();
    expect(manifest.compute).toEqual({});
    expect(manifest.staticAssets).toBe("static");
    expect(manifest.routes.at(-1)).toEqual({
      source: "^/.*$",
      methods: ["GET", "HEAD"],
      target: { kind: "rewrite", targetUri: "/index.html" },
      condition: acceptsHtml,
    });
    const immutableRoutes = manifest.routes.filter(
      (route: { source: string; target: { cacheControl?: string } }) =>
        route.source.startsWith("^/assets/") &&
        route.target.cacheControl?.includes("immutable"),
    );
    expect(immutableRoutes.length).toBeGreaterThan(0);
    const staticDir = path.join(root, ".amplify", "static");
    expect(fs.existsSync(path.join(staticDir, "index.html"))).toBe(true);
    expect(fs.existsSync(path.join(staticDir, "robots.txt"))).toBe(true);
    const assets = fs.readdirSync(path.join(staticDir, "assets"));
    expect(assets.some((name) => name.endsWith(".js"))).toBe(true);
  });

  it("emits clean URLs for extra MPA pages and no catch-all for appType mpa", async () => {
    write("about.html", "<!doctype html><html><body>about</body></html>");
    await build(
      config({
        appType: "mpa",
        build: {
          rollupOptions: {
            input: {
              main: path.join(root, "index.html"),
              about: path.join(root, "about.html"),
            },
          },
        },
      }),
    );

    const manifest = readManifest();
    const sources = manifest.routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/about$");
    expect(sources).not.toContain("^/.*$");
  });

  it("includes files written by a later plugin's closeBundle, even an async one", async () => {
    // closeBundle is a parallel hook: without sequential ordering an earlier
    // plugin's pending write can lose the race against the deployment copy.
    const lateWriter = {
      name: "late-writer",
      enforce: "post" as const,
      async closeBundle() {
        await new Promise((resolve) => setTimeout(resolve, 200));
        fs.writeFileSync(
          path.join(root, "dist", "sw.js"),
          "self.skipWaiting()",
        );
      },
    };
    await build({ ...config(), plugins: [lateWriter, amplify()] });

    expect(fs.existsSync(path.join(root, ".amplify", "static", "sw.js"))).toBe(
      true,
    );
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).toContain("^/sw\\.js$");
  });

  it("deploys what the bundler wrote when output.dir overrides outDir", async () => {
    await build(config()); // seed a stale default dist/
    write(
      "index.html",
      "<!doctype html><html><body>updated home</body></html>",
    );
    await build(
      config({
        build: {
          rollupOptions: { output: { dir: path.join(root, "publish") } },
        },
      }),
    );

    const deployed = fs.readFileSync(
      path.join(root, ".amplify", "static", "index.html"),
      "utf8",
    );
    expect(deployed).toContain("updated home");
  });

  it("refuses an outDir inside .amplify instead of erasing the build", async () => {
    await expect(
      build(config({ build: { outDir: ".amplify/static" } })),
    ).rejects.toThrow(/outside \.amplify/);
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "index.html")),
    ).toBe(true);
  });

  it("anchors .amplify at the project root when vite's root is a subdirectory", async () => {
    write("package.json", '{ "name": "fixture", "private": true }\n');
    fs.mkdirSync(path.join(root, "client", "src"), { recursive: true });
    fs.renameSync(
      path.join(root, "index.html"),
      path.join(root, "client", "index.html"),
    );
    fs.renameSync(
      path.join(root, "src", "main.js"),
      path.join(root, "client", "src", "main.js"),
    );
    fs.renameSync(
      path.join(root, "src", "style.css"),
      path.join(root, "client", "src", "style.css"),
    );
    await build(
      config({
        root: path.join(root, "client"),
        publicDir: false,
        build: { outDir: "../dist" },
      }),
    );

    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(true);
    expect(fs.existsSync(path.join(root, "client", ".amplify"))).toBe(false);
  });

  it("emits nothing and surfaces the real error when the build fails", async () => {
    write("src/main.js", 'import "./does-not-exist.js";\n');
    await expect(build(config())).rejects.toThrow(/does-not-exist/);
    expect(fs.existsSync(path.join(root, ".amplify"))).toBe(false);
  });

  it("honors custom outDir, nested assetsDir, and a disabled publicDir", async () => {
    await build(
      config({
        publicDir: false,
        build: { outDir: "out/web", assetsDir: "static/js" },
      }),
    );

    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "robots.txt")),
    ).toBe(false);
    const manifest = readManifest();
    const sources = manifest.routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources.some((s: string) => s.startsWith("^/static/js/"))).toBe(
      true,
    );
    expect(
      fs.readdirSync(path.join(root, ".amplify", "static", "static", "js"))
        .length,
    ).toBeGreaterThan(0);
  });

  it("reads the client environment's build overrides", async () => {
    await build(
      config({ environments: { client: { build: { outDir: "dist/web" } } } }),
    );

    expect(fs.existsSync(path.join(root, "dist", "web", "index.html"))).toBe(
      true,
    );
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "index.html")),
    ).toBe(true);
  });

  it("emits nothing when the bundle is not written to disk", async () => {
    await build(config({ build: { write: false } }));
    expect(fs.existsSync(path.join(root, ".amplify"))).toBe(false);
  });

  it("honors copyPublicDir false and excludes a string-path manifest", async () => {
    await build(
      config({ build: { copyPublicDir: false, manifest: "build-meta.json" } }),
    );

    const staticDir = path.join(root, ".amplify", "static");
    expect(fs.existsSync(path.join(staticDir, "robots.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "dist", "build-meta.json"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(staticDir, "build-meta.json"))).toBe(false);
  });

  it("routes sourcemaps without claiming immutability", async () => {
    await build(config({ build: { sourcemap: true } }));

    const manifest = readManifest();
    const mapRoutes = manifest.routes.filter(
      (route: { source: string; target: { cacheControl?: string } }) =>
        route.source.endsWith("\\.map$"),
    );
    expect(mapRoutes.length).toBeGreaterThan(0);
    for (const route of mapRoutes) {
      expect(route.target.cacheControl).not.toContain("immutable");
    }
  });

  it("deploys worker output", async () => {
    write("src/worker.js", 'self.postMessage("w");\n');
    write(
      "src/main.js",
      'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\n',
    );
    await build(config());

    const staticAssets = fs.readdirSync(
      path.join(root, ".amplify", "static", "assets"),
    );
    expect(staticAssets.some((name) => name.includes("worker"))).toBe(true);
    const manifest = readManifest();
    const workerRoute = manifest.routes.find((route: { source: string }) =>
      route.source.includes("worker"),
    );
    expect(workerRoute).toBeTruthy();
  });

  it("keeps immutable classification across multiple outputs", async () => {
    await build(
      config({
        build: {
          rollupOptions: {
            output: [
              {
                entryFileNames: "assets/[name]-[hash].js",
                chunkFileNames: "assets/[name]-[hash].js",
                assetFileNames: "assets/[name]-[hash][extname]",
              },
              {
                entryFileNames: "plain/[name].js",
                chunkFileNames: "plain/[name].js",
                assetFileNames: "plain/[name][extname]",
              },
            ],
          },
        },
      }),
    );

    const manifest = readManifest();
    const hashedRoutes = manifest.routes.filter(
      (route: { source: string; target: { cacheControl?: string } }) =>
        route.source.startsWith("^/assets/") &&
        route.target.cacheControl?.includes("immutable"),
    );
    expect(hashedRoutes.length).toBeGreaterThan(0);
    const plainRoutes = manifest.routes.filter((route: { source: string }) =>
      route.source.startsWith("^/plain/"),
    );
    expect(plainRoutes.length).toBeGreaterThan(0);
    for (const route of plainRoutes) {
      expect(route.target.cacheControl).not.toContain("immutable");
    }
  });

  it("serves from the base path and redirects the out-of-base entry paths", async () => {
    await build(config({ base: "/sub/" }));

    const manifest = readManifest();
    expect(manifest.routes.slice(-2)).toEqual([
      {
        source: "^/$",
        target: { kind: "redirect", statusCode: 302, targetUri: "/sub/" },
      },
      {
        source: "^/index\\.html$",
        target: { kind: "redirect", statusCode: 302, targetUri: "/sub/" },
      },
    ]);
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "sub", "index.html")),
    ).toBe(true);
  });

  it("serves a percent-encoded base at the spelling browsers request", async () => {
    await build(config({ base: "/my%20app/" }));

    const manifest = readManifest();
    const sources = manifest.routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources.some((s: string) => s.startsWith("^/my%20app/"))).toBe(true);
    expect(sources.some((s: string) => s.includes("%2520"))).toBe(false);
    expect(manifest.routes.at(-2).target.targetUri).toBe("/my%20app/");
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "static", "my app", "index.html"),
      ),
    ).toBe(true);
  });

  it("treats a relative base as the root", async () => {
    await build(config({ base: "./" }));

    expect(readManifest().routes.at(-1)).toEqual({
      source: "^/.*$",
      methods: ["GET", "HEAD"],
      target: { kind: "rewrite", targetUri: "/index.html" },
      condition: acceptsHtml,
    });
  });

  it("refuses library mode", async () => {
    write("src/lib.js", "export const x = 1;\n");
    await expect(
      build(
        config({
          build: { lib: { entry: "src/lib.js", formats: ["es"] } },
        }),
      ),
    ).rejects.toThrow(/library mode/);
  });

  it("does nothing on an ssr build", async () => {
    write("src/server.js", "export function render() { return 'ok'; }\n");
    await build(config({ build: { ssr: "src/server.js" } }));

    expect(fs.existsSync(path.join(root, ".amplify"))).toBe(false);
  });

  it("serves a scheme-relative CDN base from its pathname", async () => {
    await build(config({ base: "//cdn.example.com/assets-v1/" }));

    const manifest = readManifest();
    const sources = manifest.routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources.some((s: string) => s.startsWith("^//"))).toBe(false);
    expect(sources.some((s: string) => s.startsWith("^/assets-v1/"))).toBe(
      true,
    );
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "static", "assets-v1", "index.html"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "cdn.example.com")),
    ).toBe(false);
  });

  it("marks a favicon miss for the 404 preview gives it", async () => {
    await build(config());
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    const favicon = sources.indexOf("^/favicon\\.ico$");
    expect(favicon).toBeGreaterThanOrEqual(0);
    expect(favicon).toBe(sources.indexOf("^/.*$") - 1);
  });

  it("revalidates a public directory index under the grouped assets prefix", async () => {
    write(
      "public/assets/guide/index.html",
      "<!doctype html><html><body>guide</body></html>",
    );
    await build(config({ appType: "mpa" }));

    const manifest = readManifest();
    const routes = manifest.routes as {
      source: string;
      target: { cacheControl?: string };
    }[];
    const slashless = routes.findIndex(
      (route) => route.source === "^/assets/guide$",
    );
    const grouped = routes.findIndex(
      (route) => route.source === "^/assets/.*$",
    );
    expect(slashless).toBeGreaterThanOrEqual(0);
    expect(grouped).toBeGreaterThanOrEqual(0);
    expect(slashless).toBeLessThan(grouped);
    expect(routes[slashless].target.cacheControl).not.toContain("immutable");
  });

  it("names output directories the deployment leaves out", async () => {
    const warnings: string[] = [];
    await build(
      config({
        customLogger: {
          info: () => {},
          warn: (message: string) => warnings.push(message),
          warnOnce: (message: string) => warnings.push(message),
          error: () => {},
          clearScreen: () => {},
          hasErrorLogged: () => false,
          hasWarned: false,
        },
        build: {
          rollupOptions: {
            output: [
              { dir: path.join(root, "dist") },
              { dir: path.join(root, "secondary") },
            ],
          },
        },
      }),
    );

    expect(
      warnings.some((message) => message.includes("out of the deployment")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "index.html")),
    ).toBe(true);
  });
});

describe("amplify plugin in builder mode", () => {
  const SERVER_SOURCE = `import * as http from "node:http";
http
  .createServer((req, res) => res.end(JSON.stringify({ rev: REVISION })))
  .listen(process.env.PORT);
`;

  function builderConfig(order: "ssr-first" | "client-first"): InlineConfig {
    const environments = {
      client: { build: { outDir: "dist/client" } },
      ssr: {
        build: {
          ssr: true,
          outDir: "dist/server",
          rollupOptions: {
            input: { server: path.join(root, "src-server", "server.mjs") },
            output: { entryFileNames: "[name].mjs" },
          },
        },
      },
    };
    return config({
      environments,
      builder: {
        sharedPlugins: true,
        async buildApp(builder) {
          const sequence =
            order === "ssr-first"
              ? [builder.environments.ssr, builder.environments.client]
              : [builder.environments.client, builder.environments.ssr];
          for (const environment of sequence) {
            await builder.build(environment);
          }
        },
      },
    });
  }

  it("emits the deployment from the client environment under sharedPlugins", async () => {
    write("src-server/server.mjs", SERVER_SOURCE.replace("REVISION", "1"));
    await (await createBuilder(builderConfig("ssr-first"))).buildApp();

    const manifest = readManifest();
    expect(manifest.compute).toEqual({});
    expect(manifest.staticAssets).toBe("static");
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "index.html")),
    ).toBe(true);
  });

  it("packages a server the ssr environment compiled before the client built", async () => {
    write("src-server/server.mjs", SERVER_SOURCE.replace("REVISION", "2"));
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/server/server.mjs", "routes": ["/api"] } } }',
    );
    await (await createBuilder(builderConfig("ssr-first"))).buildApp();

    const manifest = readManifest();
    expect(manifest.compute.api).toMatchObject({ directory: "compute/api" });
    const packaged = fs.readFileSync(
      path.join(
        root,
        ".amplify",
        "compute",
        "api",
        "app",
        "dist",
        "server",
        "server.mjs",
      ),
      "utf8",
    );
    expect(packaged).toContain("rev: 2");
  });

  it("repackages the fresh server after a client-first order", async () => {
    write("src-server/server.mjs", SERVER_SOURCE.replace("REVISION", "3"));
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/server/server.mjs", "routes": ["/api"] } } }',
    );
    // A stale server revision, dated before this process started. The client
    // build packages it, and the ssr environment's build replaces it.
    write("dist/server/server.mjs", SERVER_SOURCE.replace("REVISION", "0"));
    const past = (Date.now() - 60_000) / 1000;
    fs.utimesSync(path.join(root, "dist", "server", "server.mjs"), past, past);

    await (await createBuilder(builderConfig("client-first"))).buildApp();
    const packaged = fs.readFileSync(
      path.join(
        root,
        ".amplify",
        "compute",
        "api",
        "app",
        "dist",
        "server",
        "server.mjs",
      ),
      "utf8",
    );
    expect(packaged).toContain("rev: 3");
  });
});

describe("secondary client-consumer environments", () => {
  it("builds a widget environment without touching the deployment", async () => {
    const SERVER_SOURCE = `import * as http from "node:http";
http.createServer((req, res) => res.end("rev 1")).listen(process.env.PORT);
`;
    write("src-server/server.mjs", SERVER_SOURCE);
    write("src/widget.js", 'console.log("widget");\n');
    write(
      "amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "dist/server/server.mjs", "routes": ["/api"] } } }',
    );
    const environments = {
      client: { build: { outDir: "dist/client" } },
      ssr: {
        build: {
          ssr: true,
          outDir: "dist/server",
          rollupOptions: {
            input: { server: path.join(root, "src-server", "server.mjs") },
            output: { entryFileNames: "[name].mjs" },
          },
        },
      },
      widget: {
        consumer: "client" as const,
        build: {
          outDir: "dist/widget",
          rollupOptions: { input: path.join(root, "src", "widget.js") },
        },
      },
    };
    const full = await createBuilder(config({ environments }));
    await full.build(full.environments.ssr);
    await full.build(full.environments.client);
    const packagedPath = path.join(
      root,
      ".amplify",
      "compute",
      "api",
      "app",
      "dist",
      "server",
      "server.mjs",
    );
    expect(fs.readFileSync(packagedPath, "utf8")).toContain("rev 1");
    const manifestBefore = fs.readFileSync(
      path.join(root, ".amplify", "deployment-manifest.json"),
      "utf8",
    );

    // The backend changes on disk, but only the unrelated widget environment
    // builds: neither the packaged server nor the manifest may move.
    write("dist/server/server.mjs", SERVER_SOURCE.replace("rev 1", "rev 2"));
    const widgetOnly = await createBuilder(config({ environments }));
    await widgetOnly.build(widgetOnly.environments.widget);

    expect(fs.readFileSync(packagedPath, "utf8")).toContain("rev 1");
    expect(
      fs.readFileSync(
        path.join(root, ".amplify", "deployment-manifest.json"),
        "utf8",
      ),
    ).toBe(manifestBefore);
    expect(
      fs.existsSync(path.join(root, "dist", "widget", "widget.js")) ||
        fs.readdirSync(path.join(root, "dist", "widget")).length > 0,
    ).toBe(true);
  }, 60_000);
});

describe("a late root-selecting plugin", () => {
  it("anchors the deployment at the resolved root, declared server included", async () => {
    // The adapter's own config hook sees the original root. A post-ordered
    // config hook moves it afterwards, and the resolved root must win.
    write(
      "apps/shop/index.html",
      "<!doctype html><html><body>shop</body></html>",
    );
    write(
      "apps/shop/server.mjs",
      `import * as http from "node:http";
http.createServer((req, res) => res.end("api")).listen(process.env.PORT);
`,
    );
    write(
      "apps/shop/amplify.jsonc",
      '{ "servers": { "api": { "entrypoint": "server.mjs", "routes": ["/api"] } } }',
    );
    const lateRoot = {
      name: "late-root",
      config: {
        order: "post" as const,
        handler: async () => ({ root: path.join(root, "apps", "shop") }),
      },
    };
    await build({
      root,
      logLevel: "error" as const,
      configFile: false,
      plugins: [lateRoot, amplify()],
    });

    const manifestPath = path.join(
      root,
      "apps",
      "shop",
      ".amplify",
      "deployment-manifest.json",
    );
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(manifest.compute.api).toMatchObject({ directory: "compute/api" });
    expect(fs.existsSync(path.join(root, ".amplify"))).toBe(false);
  }, 60_000);
});

describe("parallel environment builds", () => {
  it("always finishes with a manifest when client and ssr build concurrently", async () => {
    const SERVER_SOURCE = `import * as http from "node:http";
http.createServer((req, res) => res.end("web")).listen(process.env.PORT);
`;
    write(
      "amplify.jsonc",
      '{ "servers": { "web": { "entrypoint": "dist/server/web.mjs", "routes": ["/api"] } } }',
    );
    write("src-server/web.mjs", SERVER_SOURCE);
    const environments = {
      client: { build: { outDir: "dist/client" } },
      ssr: {
        build: {
          ssr: true,
          outDir: "dist/server",
          rollupOptions: {
            input: { web: path.join(root, "src-server", "web.mjs") },
            output: { entryFileNames: "[name].mjs" },
          },
        },
      },
    };
    for (let round = 0; round < 3; round++) {
      const builder = await createBuilder(
        config({
          environments,
          builder: {
            sharedPlugins: true,
            async buildApp(builderApi) {
              await Promise.all([
                builderApi.build(builderApi.environments.client),
                builderApi.build(builderApi.environments.ssr),
              ]);
            },
          },
        }),
      );
      await builder.buildApp();
      expect(
        fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(root, ".amplify", "deployment-manifest.pending.json"),
        ),
      ).toBe(false);
      expect(readManifest().compute.web).toMatchObject({
        directory: "compute/web",
      });
    }
  }, 120_000);
});

describe("public files that share a built template's name", () => {
  it("keeps the renderer's template compute-routed under copyPublicDir: false", async () => {
    const PAGE_SERVER = `import * as http from "node:http";
http.createServer((req, res) => res.end("<html>RENDERED</html>")).listen(process.env.PORT);
`;
    write("page-server.mjs", PAGE_SERVER);
    write(
      "amplify.jsonc",
      '{ "servers": { "pages": { "entrypoint": "page-server.mjs", "routes": ["/"] } } }',
    );
    // A stale or unrelated public index. It is not copied, so the emitted
    // index.html is the transformed template and belongs to the renderer.
    write(
      "public/index.html",
      "<!doctype html><html><body>public</body></html>",
    );
    await build(config({ build: { copyPublicDir: false } }));
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    expect(sources).not.toContain("^/index\\.html$");
    expect(readManifest().routes.at(-1)).toMatchObject({
      source: "^/.*$",
      target: { kind: "compute", computeName: "pages" },
    });
  }, 60_000);

  it("tells a verbatim public html from a built page by bytes, not name", async () => {
    const PAGE_SERVER = `import * as http from "node:http";
http.createServer((req, res) => res.end("<html>RENDERED</html>")).listen(process.env.PORT);
`;
    write("page-server.mjs", PAGE_SERVER);
    write(
      "amplify.jsonc",
      '{ "servers": { "pages": { "entrypoint": "page-server.mjs", "routes": ["/"] } } }',
    );
    write(
      "public/terms.html",
      "<!doctype html><html><body>verbatim terms</body></html>",
    );
    await build(config());
    const sources = readManifest().routes.map(
      (route: { source: string }) => route.source,
    );
    // Copied verbatim: a user page, served statically.
    expect(sources).toContain("^/terms\\.html$");
    // The transformed template never matches its source bytes.
    expect(sources).not.toContain("^/index\\.html$");
  }, 60_000);
});
