import { describe, expect, it } from "vitest";
import {
  collectImmutableFiles,
  collectWorkerHashedFiles,
  recordWorkerEvidence,
  templateToRegex,
  wrapAssetFileNames,
  type WorkerEvidence,
} from "../src/hashed-files.js";

describe("templateToRegex", () => {
  it("matches Vite's default asset template", () => {
    const regex = templateToRegex("assets/[name]-[hash][extname]");
    expect(regex?.test("assets/index-DUwU7rsk.js")).toBe(true);
    expect(regex?.test("assets/logo-B7Tmva_g.svg")).toBe(true);
    expect(regex?.test("assets/nested/name-Abc12345.js")).toBe(true);
    expect(regex?.test("sw.js")).toBe(false);
    expect(regex?.test("assets/manifest.json")).toBe(false);
  });

  it("supports [hash:N], [ext] and unknown tokens", () => {
    expect(
      templateToRegex("js/[name].[hash:16].[ext]")?.test(
        "js/app.a1b2c3d4e5f6a7b8.js",
      ),
    ).toBe(true);
    expect(
      templateToRegex("[name]-[hash]-[format].js")?.test("x-BpFAUJ5a-es.js"),
    ).toBe(true);
  });

  it("returns undefined for hashless strings", () => {
    expect(templateToRegex("assets/[name][extname]")).toBeUndefined();
    expect(templateToRegex(undefined)).toBeUndefined();
  });

  it("requires the exact hash length Rollup produces", () => {
    const regex = templateToRegex("assets/[name]-[hash][extname]");
    expect(regex?.test("assets/version-latest.txt")).toBe(false);
    expect(regex?.test("assets/app-Abc1234.js")).toBe(false);
    expect(regex?.test("assets/app-Abc123456.js")).toBe(false);
    expect(templateToRegex("[name].[hash:6].js")?.test("app.a1b2c3.js")).toBe(
      true,
    );
    expect(templateToRegex("[name].[hash:6].js")?.test("app.a1b2c3d4.js")).toBe(
      false,
    );
  });

  it("clamps a requested hash length to Rollup's 21-character maximum", () => {
    const regex = templateToRegex("[name]-[hash:32][extname]");
    expect(regex?.test("brand-a1b2c3d4e5f6a7b8c9d2e.svg")).toBe(true);
    expect(regex?.test(`brand-${"a".repeat(32)}.svg`)).toBe(false);
  });

  it("expands [hash:0] to Rollup's default 8 characters", () => {
    const regex = templateToRegex("[name]-[hash:0][extname]");
    expect(regex?.test("app-Abc12345.js")).toBe(true);
    expect(regex?.test("app-A.js")).toBe(false);
  });

  it("pins [name] to the asset's own name when known", () => {
    const template = "assets/[name]-[hash][extname]";
    const pinned = templateToRegex(template, "version.txt");
    expect(pinned?.test("assets/version-B2xw9pQz.txt")).toBe(true);
    // An eight-letter tag still fits the hash alphabet, but the pinned pattern
    // accepts it only under the declaring asset's own name.
    expect(pinned?.test("assets/other-national.txt")).toBe(false);
    expect(
      templateToRegex(template, "no-ext")?.test("assets/no-ext-A1b2C3d4"),
    ).toBe(true);
  });

  it("pins [name] through the output's sanitizeFileName", () => {
    const lower = (name: string) => name.toLowerCase();
    const regex = templateToRegex(
      "assets/[name]-[hash][extname]",
      "BrandMark.svg",
      lower,
    );
    expect(regex?.test("assets/brandmark-B7Tmva_g.svg")).toBe(true);
    expect(regex?.test("assets/BrandMark-B7Tmva_g.svg")).toBe(false);
  });

  it("sanitizes the full name before stripping the extension, as Rollup does", () => {
    // An extension-sensitive sanitizer must see the same input it sees in
    // Rollup: the whole source name, extension still on.
    const svgOnly = (name: string) =>
      name.endsWith(".svg") ? name.toLowerCase() : name;
    const regex = templateToRegex(
      "assets/[name]-[hash][extname]",
      "BrandMark.svg",
      svgOnly,
    );
    expect(regex?.test("assets/brandmark-B7Tmva_g.svg")).toBe(true);
    expect(regex?.test("assets/BrandMark-B7Tmva_g.svg")).toBe(false);
  });
});

/** Simulates one Rollup output: wraps the template, then applies it per asset. */
function output(assetFileNames: unknown, sanitizeFileName?: unknown) {
  const options = wrapAssetFileNames({
    assetFileNames,
    ...(sanitizeFileName === undefined ? {} : { sanitizeFileName }),
  });
  return {
    options,
    apply(asset: { names: string[]; source: string }) {
      (options.assetFileNames as (info: unknown) => string)(asset);
    },
  };
}

describe("collectImmutableFiles", () => {
  it("trusts Rolldown's per-file immutable flag", () => {
    const immutable = new Set<string>();
    collectImmutableFiles(
      { assetFileNames: () => "ignored" },
      {
        "assets/a-Xy12AbCd.js": {
          type: "chunk",
          fileName: "assets/a-Xy12AbCd.js",
          immutable: true,
        },
        "index.html": {
          type: "asset",
          fileName: "index.html",
          immutable: false,
        },
        "sw.js": { type: "asset", fileName: "sw.js", immutable: false },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set(["assets/a-Xy12AbCd.js"]));
  });

  it("classifies Rollup chunks by the unexpanded hash placeholder", () => {
    const immutable = new Set<string>();
    collectImmutableFiles(
      {},
      {
        "assets/index-DUwU7rsk.js": {
          type: "chunk",
          fileName: "assets/index-DUwU7rsk.js",
          preliminaryFileName: "assets/index-!~{001}~.js",
        },
        "server.js": {
          type: "chunk",
          fileName: "server.js",
          preliminaryFileName: "server.js",
        },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set(["assets/index-DUwU7rsk.js"]));
  });

  it("classifies only the Rollup assets the template was applied to", () => {
    const template = "assets/[name]-[hash][extname]";
    const out = output(template);
    out.apply({ names: ["style.css"], source: "body{}" });
    const immutable = new Set<string>();
    collectImmutableFiles(
      out.options,
      {
        "assets/style-B7Tmva_g.css": {
          type: "asset",
          fileName: "assets/style-B7Tmva_g.css",
          names: ["style.css"],
          source: "body{}",
        },
        // Same template shape, but never template-applied: explicit fileName.
        "assets/version-snapshot.txt": {
          type: "asset",
          fileName: "assets/version-snapshot.txt",
          names: ["version.txt"],
          source: "v1",
        },
        "assets/version-20261215.txt": {
          type: "asset",
          fileName: "assets/version-20261215.txt",
          names: ["version.txt"],
          source: "v1",
        },
        "sw.js": { type: "asset", fileName: "sw.js", names: [], source: "x" },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set(["assets/style-B7Tmva_g.css"]));
  });

  it("resolves function templates through the real invocation", () => {
    const assetFileNames = (info: { names?: string[] }) =>
      info.names?.[0]?.endsWith(".css")
        ? "css/[name]-[hash][extname]"
        : "assets/[name][extname]";
    const out = output(assetFileNames);
    out.apply({ names: ["style.css"], source: "body{}" });
    out.apply({ names: ["logo.svg"], source: "<svg/>" });
    const immutable = new Set<string>();
    collectImmutableFiles(
      out.options,
      {
        "css/style-B7Tmva_g.css": {
          type: "asset",
          fileName: "css/style-B7Tmva_g.css",
          names: ["style.css"],
          source: "body{}",
        },
        "assets/logo.svg": {
          type: "asset",
          fileName: "assets/logo.svg",
          names: ["logo.svg"],
          source: "<svg/>",
        },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set(["css/style-B7Tmva_g.css"]));
  });

  it("applies sanitizeFileName when pinning the recorded name", () => {
    const template = "assets/[name]-[hash][extname]";
    const out = output(template, (name: string) => name.toLowerCase());
    out.apply({ names: ["BrandMark.svg"], source: "<svg/>" });
    const immutable = new Set<string>();
    collectImmutableFiles(
      out.options,
      {
        "assets/brandmark-B7Tmva_g.svg": {
          type: "asset",
          fileName: "assets/brandmark-B7Tmva_g.svg",
          names: ["BrandMark.svg"],
          source: "<svg/>",
        },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set(["assets/brandmark-B7Tmva_g.svg"]));
  });

  it("keeps immutability under an extension-sensitive sanitizeFileName", () => {
    const template = "assets/[name]-[hash][extname]";
    const out = output(template, (name: string) =>
      name.endsWith(".svg") ? name.toLowerCase() : name,
    );
    out.apply({ names: ["BrandMark.svg"], source: "<svg/>" });
    const immutable = new Set<string>();
    collectImmutableFiles(
      out.options,
      {
        "assets/brandmark-B7Tmva_g.svg": {
          type: "asset",
          fileName: "assets/brandmark-B7Tmva_g.svg",
          names: ["BrandMark.svg"],
          source: "<svg/>",
        },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set(["assets/brandmark-B7Tmva_g.svg"]));
  });

  it("never classifies html or record-less assets, however hash-like the name", () => {
    const immutable = new Set<string>();
    collectImmutableFiles(
      wrapAssetFileNames({ assetFileNames: "[name]-[hash][extname]" }),
      {
        "my-page.html": {
          type: "asset",
          fileName: "my-page.html",
          names: [],
          source: "<html/>",
        },
        "og-image.png": {
          type: "asset",
          fileName: "og-image.png",
          names: [],
          source: "png",
        },
        "hashed-page.html": {
          type: "asset",
          fileName: "hashed-page.html",
          immutable: true,
        },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set());
  });

  it("never marks a fixed-name alias immutable when it shares a hashed asset's identity", () => {
    const template = "assets/[name]-[hash][extname]";
    // One template application, but two files carry the identity: the hashed
    // asset and its emitFile alias, whose tag also fits the hash shape.
    const out = output(template);
    out.apply({ names: ["catalog.txt"], source: "catalog-v1" });
    const immutable = new Set<string>();
    collectImmutableFiles(
      out.options,
      {
        "assets/catalog-B2xw9pQz.txt": {
          type: "asset",
          fileName: "assets/catalog-B2xw9pQz.txt",
          names: ["catalog.txt"],
          source: "catalog-v1",
        },
        "assets/catalog-snapshot.txt": {
          type: "asset",
          fileName: "assets/catalog-snapshot.txt",
          names: ["catalog.txt"],
          source: "catalog-v1",
        },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set());
  });

  it("scopes template applications to their own output", () => {
    // Two `output` entries each emit the catalog. The hash template applies
    // once per output, and each output also writes the fixed-name alias.
    // Counting applications globally would let two applications cover one
    // output's two files and mark the alias immutable. Per-output records
    // keep the ambiguity visible.
    const template = "assets/[name]-[hash][extname]";
    const bundleFor = (hash: string) => ({
      [`assets/catalog-${hash}.txt`]: {
        type: "asset" as const,
        fileName: `assets/catalog-${hash}.txt`,
        names: ["catalog.txt"],
        source: "catalog-v1",
      },
      "assets/catalog-snapshot.txt": {
        type: "asset" as const,
        fileName: "assets/catalog-snapshot.txt",
        names: ["catalog.txt"],
        source: "catalog-v1",
      },
    });
    const first = output(template);
    const second = output(template);
    first.apply({ names: ["catalog.txt"], source: "catalog-v1" });
    second.apply({ names: ["catalog.txt"], source: "catalog-v1" });

    const immutable = new Set<string>();
    collectImmutableFiles(first.options, bundleFor("B2xw9pQz"), immutable);
    collectImmutableFiles(second.options, bundleFor("C3yx8qRw"), immutable);
    expect(immutable).toEqual(new Set());
  });

  it("consumes the record per collection, so watch rebuilds observe afresh", () => {
    const template = "assets/[name]-[hash][extname]";
    const out = output(template);
    const bundle = {
      "assets/style-B7Tmva_g.css": {
        type: "asset" as const,
        fileName: "assets/style-B7Tmva_g.css",
        names: ["style.css"],
        source: "body{}",
      },
    };
    out.apply({ names: ["style.css"], source: "body{}" });
    const first = new Set<string>();
    collectImmutableFiles(out.options, bundle, first);
    expect(first).toEqual(new Set(["assets/style-B7Tmva_g.css"]));

    // A watch rebuild that does not apply the template to the asset must not
    // inherit the last cycle's observation.
    const second = new Set<string>();
    collectImmutableFiles(out.options, bundle, second);
    expect(second).toEqual(new Set());

    out.apply({ names: ["style.css"], source: "body{}" });
    const third = new Set<string>();
    collectImmutableFiles(out.options, bundle, third);
    expect(third).toEqual(new Set(["assets/style-B7Tmva_g.css"]));
  });

  it("identifies assets whose bytes change between naming and writeBundle", () => {
    const template = "assets/[name]-[hash][extname]";
    // Vite names CSS with an internal marker it strips again before
    // writeBundle. Identity must survive the content change.
    const out = output(template);
    out.apply({
      names: ["index.css"],
      source: "/*$vite$:1*/body{color:teal}",
    });
    const immutable = new Set<string>();
    collectImmutableFiles(
      out.options,
      {
        "assets/index-W1erjkBN.css": {
          type: "asset",
          fileName: "assets/index-W1erjkBN.css",
          names: ["index.css"],
          source: "body{color:teal}",
        },
      },
      immutable,
    );
    expect(immutable).toEqual(new Set(["assets/index-W1erjkBN.css"]));
  });
});

describe("worker evidence", () => {
  const workerPipeline = (plugins: unknown[], clientPlugins: unknown[]) => ({
    worker: {
      plugins: async () => ({
        plugins,
        environments: { client: { plugins: clientPlugins } },
      }),
    },
  });

  it("appends a recorder to the resolved worker pipeline once", async () => {
    const evidence: WorkerEvidence = new Set();
    const config = workerPipeline([{ name: "user" }], [{ name: "user" }]);
    recordWorkerEvidence(config, evidence);
    recordWorkerEvidence(config, evidence);
    const resolved = await (
      config.worker.plugins as () => Promise<{
        plugins: { name: string }[];
        environments: { client: { plugins: { name: string }[] } };
      }>
    )();
    expect(resolved.plugins.map((plugin) => plugin.name)).toEqual([
      "user",
      "amplify:worker-evidence",
    ]);
    expect(
      resolved.environments.client.plugins.map((plugin) => plugin.name),
    ).toEqual(["user", "amplify:worker-evidence"]);
  });

  it("records only chunks the inner build provably hashed", async () => {
    const evidence: WorkerEvidence = new Set();
    const config = workerPipeline([], []);
    recordWorkerEvidence(config, evidence);
    const resolved = await (
      config.worker.plugins as () => Promise<{
        plugins: {
          name: string;
          generateBundle: {
            handler(options: unknown, bundle: unknown): void;
          };
        }[];
      }>
    )();
    const recorder = resolved.plugins.at(-1)!;
    recorder.generateBundle.handler(
      {},
      {
        a: {
          type: "chunk",
          fileName: "assets/worker-AbCd1234.js",
          immutable: true,
        },
        b: {
          type: "chunk",
          fileName: "assets/util-EfGh5678.js",
          preliminaryFileName: "assets/util-!~{001}~.js",
        },
        c: {
          type: "chunk",
          fileName: "assets/worker-pinned.js",
          immutable: false,
        },
        d: { type: "asset", fileName: "assets/worker-AbCd1234.js.map" },
      },
    );
    expect(evidence).toEqual(
      new Set(["assets/worker-AbCd1234.js", "assets/util-EfGh5678.js"]),
    );
  });

  it("records inner-build assets through the wrapped naming template (Rollup path)", async () => {
    const evidence: WorkerEvidence = new Set();
    const config = workerPipeline([], []);
    recordWorkerEvidence(config, evidence);
    const resolved = await (
      config.worker.plugins as () => Promise<{
        plugins: {
          name: string;
          outputOptions(options: object): object | null;
          generateBundle: {
            handler(options: unknown, bundle: unknown): void;
          };
        }[];
      }>
    )();
    const recorder = resolved.plugins.at(-1)!;
    // Rollup context: no rolldownVersion, so the template gets wrapped …
    const options = recorder.outputOptions.call(
      { meta: {} },
      { assetFileNames: "job-data/[name].[hash:12][extname]" },
    ) as { assetFileNames: (info: { names: string[] }) => string };
    // … the inner build applies it to the worker's data file …
    options.assetFileNames({ names: ["rates.csv"] });
    recorder.generateBundle.handler(options, {
      a: {
        type: "asset",
        fileName: "job-data/rates.AbCdEf123456.csv",
        names: ["rates.csv"],
      },
      b: {
        type: "asset",
        fileName: "job-data/notes.txt",
        names: ["notes.txt"],
      },
    });
    // … and only the file the applied template provably named is evidence.
    expect(evidence).toEqual(new Set(["job-data/rates.AbCdEf123456.csv"]));
  });

  it("marks only outer assets whose exact names the inner builds emitted", () => {
    const into = new Set<string>();
    const evidence: WorkerEvidence = new Set(["assets/worker-AbCd1234.js"]);
    collectWorkerHashedFiles(
      {
        "assets/worker-AbCd1234.js": {
          type: "asset",
          fileName: "assets/worker-AbCd1234.js",
        },
        // Lookalikes and fixed names never borrow the policy.
        "assets/settings.js": { type: "asset", fileName: "assets/settings.js" },
        "assets/worker-snapshot.js": {
          type: "asset",
          fileName: "assets/worker-snapshot.js",
        },
      },
      evidence,
      into,
    );
    expect(into).toEqual(new Set(["assets/worker-AbCd1234.js"]));
    // Kept: a watch rebuild reuses Vite's cached worker bundle without
    // rerunning the inner build, so the name recorded on the first pass must
    // keep matching.
    expect(evidence.has("assets/worker-AbCd1234.js")).toBe(true);
  });

  it("marks nothing for an inlined worker, whose files never reach the bundle", () => {
    const into = new Set<string>();
    const evidence: WorkerEvidence = new Set(["assets/AbCd1234.js"]);
    collectWorkerHashedFiles(
      {
        "assets/settings.js": { type: "asset", fileName: "assets/settings.js" },
      },
      evidence,
      into,
    );
    expect(into).toEqual(new Set());
  });
});
