import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { ResolvedConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allServerOutputs,
  buildIdentity,
  producerKey,
  supersedeEarlierReleases,
  protectedFilesExcept,
  pruneRemovedProducers,
  readServerAssetsState,
  splitDeployedByProducer,
  writeServerAssetsState,
  type ProducerRecord,
  type ServerAssetsState,
} from "../src/server-assets-state.js";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-state-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function resolvedConfig(options: {
  configFile?: string;
  mode?: string;
  environments?: string[];
}): ResolvedConfig {
  return {
    configFile: options.configFile,
    mode: options.mode ?? "production",
    environments: Object.fromEntries(
      (options.environments ?? []).map((name) => [name, {}]),
    ),
  } as unknown as ResolvedConfig;
}

function producer(overrides: Partial<ProducerRecord>): ProducerRecord {
  return {
    environment: "pages",
    config: "vite.config.ts",
    mode: "production",
    lastRefresh: 0,
    // A virtual entry: exempt from the deleted-entry-file pruning, so each
    // test opts into file-backed entries explicitly.
    entries: ["\u0000virtual:pages"],
    outputs: [
      { dir: "dist/pages", files: ["media/a.svg"], immutable: [], base: "/" },
    ],
    deployed: ["media/a.svg"],
    conditions: [],
    workingDirectory: "",
    builtEntries: [],
    ...overrides,
  };
}

function stateWith(
  entries: Array<[string, ProducerRecord]>,
): ServerAssetsState {
  return { producers: Object.fromEntries(entries) };
}

const quiet = { info() {} };

describe("producer identity", () => {
  it("keys by environment, config file and entry modules together", () => {
    const base = buildIdentity(
      resolvedConfig({ configFile: path.join(root, "vite.config.ts") }),
      root,
    );
    expect(base).toEqual({ config: "vite.config.ts", mode: "production" });
    const keys = new Set([
      producerKey("ssr", "a.mjs", ["src/a.ts"]),
      producerKey("ssr", "b.mjs", ["src/a.ts"]),
      producerKey("pages", "a.mjs", ["src/a.ts"]),
      producerKey("ssr", "a.mjs", ["src/b.ts"]),
      producerKey("ssr", "a.mjs", ["src/a.ts", "src/b.ts"]),
    ]);
    expect(keys.size).toBe(5);
    // Mode and output directory are not part of the identity: the same entry
    // rebuilt under another mode or into another directory is the same
    // producer.
    expect(producerKey("ssr", "a.mjs", ["src/a.ts"])).toBe(
      producerKey("ssr", "a.mjs", ["src/a.ts"]),
    );
  });

  it("uses an empty config for inline configs", () => {
    expect(buildIdentity(resolvedConfig({}), root)).toEqual({
      config: "",
      mode: "production",
    });
  });
});

describe("pruneRemovedProducers", () => {
  it("prunes a recorded custom environment that its own build does not declare", () => {
    fs.writeFileSync(path.join(root, "vite.config.ts"), "export default {}");
    const state = stateWith([["k", producer({})]]);
    pruneRemovedProducers(
      state,
      resolvedConfig({
        configFile: path.join(root, "vite.config.ts"),
        environments: [],
      }),
      root,
      quiet,
    );
    expect(Object.keys(state.producers)).toEqual([]);
  });

  it("keeps it while its build still declares it", () => {
    fs.writeFileSync(path.join(root, "vite.config.ts"), "export default {}");
    const state = stateWith([["k", producer({})]]);
    pruneRemovedProducers(
      state,
      resolvedConfig({
        configFile: path.join(root, "vite.config.ts"),
        environments: ["pages"],
      }),
      root,
      quiet,
    );
    expect(Object.keys(state.producers)).toEqual(["k"]);
  });

  it("never retires another config file's environment while that file exists", () => {
    fs.writeFileSync(path.join(root, "vite.pages.mjs"), "export default {}");
    fs.writeFileSync(path.join(root, "vite.client.mjs"), "export default {}");
    const state = stateWith([["k", producer({ config: "vite.pages.mjs" })]]);
    pruneRemovedProducers(
      state,
      resolvedConfig({ configFile: path.join(root, "vite.client.mjs") }),
      root,
      quiet,
    );
    expect(Object.keys(state.producers)).toEqual(["k"]);
  });

  it("never retires another mode's environment of the same config file", () => {
    fs.writeFileSync(path.join(root, "vite.shared.mjs"), "export default {}");
    const state = stateWith([
      ["k", producer({ config: "vite.shared.mjs", mode: "catalog" })],
    ]);
    pruneRemovedProducers(
      state,
      resolvedConfig({
        configFile: path.join(root, "vite.shared.mjs"),
        mode: "shop",
      }),
      root,
      quiet,
    );
    expect(Object.keys(state.producers)).toEqual(["k"]);
  });

  it("prunes any producer whose recording config file is gone", () => {
    const state = stateWith([
      ["a", producer({ config: "vite.deleted.mjs" })],
      ["b", producer({ environment: "ssr", config: "vite.deleted.mjs" })],
    ]);
    pruneRemovedProducers(state, resolvedConfig({}), root, quiet);
    expect(Object.keys(state.producers)).toEqual([]);
  });

  it("exempts the default ssr and client names for a same-identity build", () => {
    fs.writeFileSync(path.join(root, "vite.config.ts"), "export default {}");
    const state = stateWith([
      ["a", producer({ environment: "ssr", config: "vite.config.ts" })],
      ["b", producer({ environment: "client", config: "vite.config.ts" })],
    ]);
    pruneRemovedProducers(
      state,
      resolvedConfig({
        configFile: path.join(root, "vite.config.ts"),
        environments: [],
      }),
      root,
      quiet,
    );
    expect(Object.keys(state.producers).sort()).toEqual(["a", "b"]);
  });

  it("prunes an inline-config custom environment the same build dropped", () => {
    const state = stateWith([["k", producer({ config: "" })]]);
    pruneRemovedProducers(state, resolvedConfig({}), root, quiet);
    expect(Object.keys(state.producers)).toEqual([]);
  });
});

describe("pruneRemovedProducers: deleted entry files", () => {
  it("prunes a producer whose entry file is gone and returns its files", () => {
    fs.writeFileSync(path.join(root, "vite.config.ts"), "export default {}");
    fs.writeFileSync(path.join(root, "kept.mjs"), "export const x = 1;");
    const state = stateWith([
      [
        "renamed",
        producer({
          environment: "ssr",
          entries: ["deleted.mjs"],
          deployed: ["media/retired.svg"],
        }),
      ],
      ["alive", producer({ environment: "ssr", entries: ["kept.mjs"] })],
    ]);
    const retired = pruneRemovedProducers(
      state,
      resolvedConfig({ configFile: path.join(root, "vite.config.ts") }),
      root,
      quiet,
    );
    expect(retired).toEqual(["media/retired.svg"]);
    expect(Object.keys(state.producers)).toEqual(["alive"]);
  });

  it("re-anchors entries to a linked package that stayed while the checkout moved", () => {
    // The app moved to a deeper directory, and an npm-linked package did not.
    // The linked entry's recorded relative spelling points at nothing from
    // the new root, but the file still sits where the recorded root said, so
    // the identity re-anchors there instead of reading as deleted, keeping
    // any query the entry id carries. An entry that moved with the checkout
    // (resolves at the new root) stays as recorded, and so does one that
    // exists nowhere.
    const original = path.join(root, "apps", "store");
    const current = path.join(root, "jobs", "checkout", "apps", "store");
    const linked = path.join(root, "packages", "catalogue-plugin");
    fs.mkdirSync(path.join(current, ".amplify"), { recursive: true });
    fs.mkdirSync(linked, { recursive: true });
    fs.writeFileSync(path.join(linked, "entry.mjs"), "export default 1;\n");
    fs.mkdirSync(path.join(current, "src"), { recursive: true });
    fs.writeFileSync(path.join(current, "src", "app.mjs"), "export {};\n");
    const record = (entries: string[]) => ({
      environment: "ssr",
      config: "vite.config.ts",
      mode: "production",
      lastRefresh: 0,
      entries,
      outputs: [],
      deployed: ["media/kept.svg"],
      conditions: [],
      workingDirectory: "",
      builtEntries: [],
    });
    fs.writeFileSync(
      path.join(current, ".amplify", "server-assets.json"),
      JSON.stringify({
        root: original,
        producers: {
          stayed: record(["../../../../packages/catalogue-plugin/entry.mjs"]),
          "stayed-query": record([
            "../../../../packages/catalogue-plugin/entry.mjs?used",
          ]),
          moved: record(["src/app.mjs"]),
          gone: record(["src/deleted.mjs"]),
        },
      }),
    );
    const loaded = readServerAssetsState(current)!;
    const anchored = path
      .relative(current, path.join(linked, "entry.mjs"))
      .split(path.sep)
      .join("/");
    expect(loaded.producers.stayed.entries).toEqual([anchored]);
    expect(loaded.producers["stayed-query"].entries).toEqual([
      anchored + "?used",
    ]);
    expect(loaded.producers.moved.entries).toEqual(["src/app.mjs"]);
    expect(loaded.producers.gone.entries).toEqual(["src/deleted.mjs"]);

    // The re-anchored producers survive pruning. Only the producer whose file
    // is gone from both locations retires.
    fs.writeFileSync(path.join(current, "vite.config.ts"), "export default 0");
    const retired = pruneRemovedProducers(
      loaded,
      resolvedConfig({ configFile: path.join(current, "vite.config.ts") }),
      current,
      quiet,
    );
    expect(retired).toEqual(["media/kept.svg"]);
    expect(Object.keys(loaded.producers).sort()).toEqual([
      "moved",
      "stayed",
      "stayed-query",
    ]);
  });

  it("never re-anchors an in-project entry to the checkout it was copied from", () => {
    // The copy's old.mjs was deleted, but the original checkout (the recorded
    // root) still has one. An in-project spelling means this checkout's own
    // file, and a file deleted here is deleted, so the producer must retire
    // instead of resurrecting its asset from the original checkout.
    const original = path.join(root, "site-a");
    const copy = path.join(root, "site-b");
    fs.mkdirSync(path.join(copy, ".amplify"), { recursive: true });
    fs.mkdirSync(path.join(original, "src"), { recursive: true });
    fs.writeFileSync(path.join(original, "src", "old.mjs"), "export {};");
    const record = (entries: string[]) => ({
      environment: "ssr",
      config: "vite.config.ts",
      mode: "production",
      lastRefresh: 0,
      entries,
      outputs: [],
      deployed: ["media/retired.svg"],
      conditions: [],
      workingDirectory: "",
      builtEntries: [],
    });
    fs.writeFileSync(
      path.join(copy, ".amplify", "server-assets.json"),
      JSON.stringify({
        root: original,
        producers: {
          relative: record(["src/old.mjs"]),
        },
      }),
    );
    const loaded = readServerAssetsState(copy)!;
    expect(loaded.producers.relative.entries).toEqual(["src/old.mjs"]);

    fs.writeFileSync(path.join(copy, "vite.config.ts"), "export default 0");
    const retired = pruneRemovedProducers(
      loaded,
      resolvedConfig({ configFile: path.join(copy, "vite.config.ts") }),
      copy,
      quiet,
    );
    expect(retired).toEqual(["media/retired.svg"]);
    expect(Object.keys(loaded.producers)).toEqual([]);
  });

  it("re-anchors only when the entry's package is absent from this checkout", () => {
    // A sibling package copied with the workspace keeps its directory at the
    // current-relative location, so a missing entry file there means the
    // entry was deleted, and the original checkout does not resurrect it. A
    // package absent from this checkout entirely (a linked dependency at a
    // fixed location) still re-anchors.
    const original = path.join(root, "ws-a", "apps", "store");
    const copy = path.join(root, "moved", "ws-b", "apps", "store");
    fs.mkdirSync(path.join(copy, ".amplify"), { recursive: true });
    // The sibling traveled with the copy. Its old entry file exists only in
    // ws-a, but the package directory exists in both.
    fs.mkdirSync(path.join(root, "ws-a", "packages", "catalogue"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(root, "moved", "ws-b", "packages", "catalogue"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, "ws-a", "packages", "catalogue", "entry.mjs"),
      "export {};",
    );
    // A fixed outside package, present only through the original root's
    // spelling. Neither the file nor its directory exists relative to the
    // copy.
    fs.mkdirSync(path.join(root, "fixed-dep"), { recursive: true });
    fs.writeFileSync(path.join(root, "fixed-dep", "entry.mjs"), "export {};");
    const record = (entries: string[]) => ({
      environment: "ssr",
      config: "vite.config.ts",
      mode: "production",
      lastRefresh: 0,
      entries,
      outputs: [],
      deployed: [],
      conditions: [],
      workingDirectory: "",
      builtEntries: [],
    });
    fs.writeFileSync(
      path.join(copy, ".amplify", "server-assets.json"),
      JSON.stringify({
        root: original,
        producers: {
          sibling: record(["../../packages/catalogue/entry.mjs"]),
          fixed: record(["../../../fixed-dep/entry.mjs"]),
        },
      }),
    );
    const loaded = readServerAssetsState(copy)!;
    // The sibling's spelling is kept because its package traveled, so the
    // deleted entry prunes. The fixed package re-anchors to the location that
    // has it.
    expect(loaded.producers.sibling.entries).toEqual([
      "../../packages/catalogue/entry.mjs",
    ]);
    expect(loaded.producers.fixed.entries).toEqual([
      path
        .relative(copy, path.join(root, "fixed-dep", "entry.mjs"))
        .split(path.sep)
        .join("/"),
    ]);
  });

  it("decides relocation by package identity, not directory presence", () => {
    // An unrelated same-named directory in the destination, even one with a
    // different package manifest, must not retire a fixed external package
    // that still resolves. A package whose manifest traveled to the same
    // relative location retires entries whose subdirectory was reorganized
    // away, instead of resurrecting them.
    const original = path.join(root, "team-a", "store");
    const copy = path.join(root, "team-b", "store");
    fs.mkdirSync(path.join(copy, ".amplify"), { recursive: true });
    // The fixed external package at team-a/shared, fully present.
    fs.mkdirSync(path.join(root, "team-a", "shared", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, "team-a", "shared", "package.json"),
      '{ "name": "store-catalog" }',
    );
    fs.writeFileSync(
      path.join(root, "team-a", "shared", "src", "entry.mjs"),
      "export {};",
    );
    // The decoy at team-b/shared: same directory shape, different manifest.
    fs.mkdirSync(path.join(root, "team-b", "shared", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, "team-b", "shared", "package.json"),
      '{ "name": "design-notes" }',
    );
    // A sibling package that traveled (same name at the same relative spot),
    // whose old entry subdirectory was reorganized away in the copy.
    for (const base of ["team-a", "team-b"]) {
      fs.mkdirSync(path.join(root, base, "catalogue", "src", "pages"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(root, base, "catalogue", "package.json"),
        '{ "name": "store-catalogue" }',
      );
    }
    fs.mkdirSync(path.join(root, "team-a", "catalogue", "src", "archive"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, "team-a", "catalogue", "src", "archive", "page.mjs"),
      "export {};",
    );
    const record = (entries: string[]) => ({
      environment: "ssr",
      config: "vite.config.ts",
      mode: "production",
      lastRefresh: 0,
      entries,
      outputs: [],
      deployed: [],
      conditions: [],
      workingDirectory: "",
      builtEntries: [],
    });
    fs.writeFileSync(
      path.join(copy, ".amplify", "server-assets.json"),
      JSON.stringify({
        root: original,
        producers: {
          fixed: record(["../shared/src/entry.mjs"]),
          reorganized: record(["../catalogue/src/archive/page.mjs"]),
        },
      }),
    );
    const loaded = readServerAssetsState(copy)!;
    // The fixed package re-anchors to its original, still-present location
    // despite the decoy directory.
    expect(loaded.producers.fixed.entries).toEqual([
      path
        .relative(copy, path.join(root, "team-a", "shared", "src", "entry.mjs"))
        .split(path.sep)
        .join("/"),
    ]);
    // The traveled package keeps its spelling, so the gone entry prunes.
    expect(loaded.producers.reorganized.entries).toEqual([
      "../catalogue/src/archive/page.mjs",
    ]);
  });

  it("looks past nameless module-format manifests for package identity", () => {
    // A nested package.json holding only {"type":"module"} sets module
    // format, not identity. Both relocation directions must compare the
    // nearest named manifest above such a marker.
    const original = path.join(root, "team-a", "store");
    const copy = path.join(root, "team-b", "store");
    fs.mkdirSync(path.join(copy, ".amplify"), { recursive: true });
    // A fixed external package whose entry sits under an esm format marker.
    // The destination has an unrelated package with its own nameless marker
    // at the same relative spot.
    for (const [base, name] of [
      ["team-a", '{ "name": "store-catalog" }'],
      ["team-b", '{ "name": "design-notes" }'],
    ] as const) {
      fs.mkdirSync(path.join(root, base, "shared", "esm"), {
        recursive: true,
      });
      fs.writeFileSync(path.join(root, base, "shared", "package.json"), name);
      fs.writeFileSync(
        path.join(root, base, "shared", "esm", "package.json"),
        '{ "type": "module" }',
      );
    }
    fs.writeFileSync(
      path.join(root, "team-a", "shared", "esm", "entry.mjs"),
      "export {};",
    );
    // A package that traveled by name, whose old renderer subdirectory (and
    // its format marker) was removed in the copy.
    for (const base of ["team-a", "team-b"]) {
      fs.mkdirSync(path.join(root, base, "catalogue"), { recursive: true });
      fs.writeFileSync(
        path.join(root, base, "catalogue", "package.json"),
        '{ "name": "store-catalogue" }',
      );
    }
    fs.mkdirSync(path.join(root, "team-a", "catalogue", "esm"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, "team-a", "catalogue", "esm", "package.json"),
      '{ "type": "module" }',
    );
    fs.writeFileSync(
      path.join(root, "team-a", "catalogue", "esm", "renderer.mjs"),
      "export {};",
    );
    const record = (entries: string[]) => ({
      environment: "ssr",
      config: "vite.config.ts",
      mode: "production",
      lastRefresh: 0,
      entries,
      outputs: [],
      deployed: [],
      conditions: [],
      workingDirectory: "",
      builtEntries: [],
    });
    fs.writeFileSync(
      path.join(copy, ".amplify", "server-assets.json"),
      JSON.stringify({
        root: original,
        producers: {
          fixed: record(["../shared/esm/entry.mjs"]),
          reorganized: record(["../catalogue/esm/renderer.mjs"]),
        },
      }),
    );
    const loaded = readServerAssetsState(copy)!;
    // The named manifests differ, so the fixed package re-anchors to its
    // still-present original despite both nameless markers.
    expect(loaded.producers.fixed.entries).toEqual([
      path
        .relative(copy, path.join(root, "team-a", "shared", "esm", "entry.mjs"))
        .split(path.sep)
        .join("/"),
    ]);
    // The named manifest traveled, so the gone entry keeps its spelling and
    // prunes instead of resurrecting from the original checkout.
    expect(loaded.producers.reorganized.entries).toEqual([
      "../catalogue/esm/renderer.mjs",
    ]);
  });

  it("exempts virtual entries and records without entries", () => {
    fs.writeFileSync(path.join(root, "vite.config.ts"), "export default {}");
    const state = stateWith([
      [
        "virtual",
        producer({ environment: "ssr", entries: ["\u0000virtual:page"] }),
      ],
      ["stylesheet", producer({ environment: "ssr", entries: [] })],
    ]);
    const retired = pruneRemovedProducers(
      state,
      resolvedConfig({ configFile: path.join(root, "vite.config.ts") }),
      root,
      quiet,
    );
    expect(retired).toEqual([]);
    expect(Object.keys(state.producers).sort()).toEqual([
      "stylesheet",
      "virtual",
    ]);
  });
});

describe("state persistence", () => {
  it("round-trips producers", () => {
    const state = stateWith([["k", producer({})]]);
    state.ssrServer = { entrypoint: "dist/server/w.mjs", entry: "h.mjs" };
    state.agreed = { "media/shared.svg": { hash: "abc123", at: 4 } };
    state.revision = 4;
    writeServerAssetsState(root, state);
    const read = readServerAssetsState(root)!;
    expect(read.agreed).toEqual(state.agreed);
    expect(read.revision).toBe(4);
    expect(read.ssrServer).toEqual(state.ssrServer);
    expect(Object.values(read.producers)[0]).toEqual(state.producers.k);
  });

  it("ignores records and fields that do not match the current format", () => {
    const valid = producer({});
    fs.mkdirSync(path.join(root, ".amplify"), { recursive: true });
    const statePath = path.join(root, ".amplify", "server-assets.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        root,
        revision: 3,
        producers: {
          valid,
          noConditions: { ...valid, conditions: undefined },
          noLastRefresh: { ...valid, lastRefresh: undefined },
          noWorkingDirectory: { ...valid, workingDirectory: undefined },
          noBuiltEntries: { ...valid, builtEntries: undefined },
          outputWithoutBase: {
            ...valid,
            outputs: [
              { dir: "dist/pages", files: ["media/a.svg"], immutable: [] },
            ],
          },
          numericEntries: { ...valid, entries: [42] },
          notAnObject: "pages",
        },
        agreed: {
          "media/a.svg": "abc123",
          "media/b.svg": { hash: "def456" },
          "media/c.svg": { hash: "0f1e2d", at: 2 },
        },
        clientFiles: ["index.html", 7],
        clientConditions: "catalogue-live",
        staticAppType: "hybrid",
        workingDirectory: 5,
        ssrServer: { entrypoint: "dist/server/w.mjs" },
      }),
    );
    expect(() => readServerAssetsState(root)).not.toThrow();
    const read = readServerAssetsState(root)!;
    expect(read.producers).toEqual({ valid });
    expect(read.revision).toBe(3);
    expect(read.agreed).toEqual({ "media/c.svg": { hash: "0f1e2d", at: 2 } });
    expect(read.clientFiles).toEqual(["index.html"]);
    expect(read).not.toHaveProperty("clientConditions");
    expect(read).not.toHaveProperty("staticAppType");
    expect(read).not.toHaveProperty("workingDirectory");
    expect(read).not.toHaveProperty("ssrServer");

    for (const topLevel of [[], 42]) {
      fs.writeFileSync(statePath, JSON.stringify(topLevel));
      expect(readServerAssetsState(root)).toBeNull();
    }
  });
});

describe("derived views", () => {
  it("flattens outputs, splits deployed files, and protects other producers", () => {
    const state = stateWith([
      ["a", producer({ environment: "ssr", deployed: ["media/a.svg"] })],
      [
        "b",
        producer({
          environment: "ssr",
          config: "vite.b.mjs",
          outputs: [
            {
              dir: "dist/b",
              files: ["media/b.svg"],
              immutable: [],
              base: "/",
            },
          ],
          deployed: ["media/b.svg"],
        }),
      ],
    ]);
    expect(allServerOutputs(state)).toHaveLength(2);
    expect(protectedFilesExcept(state, "a")).toEqual(new Set(["media/b.svg"]));
    splitDeployedByProducer(state, ["media/b.svg"]);
    expect(state.producers.a.deployed).toEqual([]);
    expect(state.producers.b.deployed).toEqual(["media/b.svg"]);
  });
});

describe("supersedeEarlierReleases", () => {
  it("drops the same entry's earlier builds in another mode or directory and returns their files", () => {
    const entry = "src/entry-server.ts";
    const state = stateWith([
      [
        "staging",
        producer({
          environment: "ssr",
          mode: "staging",
          entries: [entry],
          deployed: ["media/brand.svg", "media/note.txt"],
        }),
      ],
      [
        "movedDir",
        producer({
          environment: "ssr",
          mode: "production",
          entries: [entry],
          outputs: [
            {
              dir: "dist/old",
              files: ["media/badge.svg"],
              immutable: [],
              base: "/",
            },
          ],
          deployed: ["media/badge.svg"],
        }),
      ],
      ["otherEnv", producer({ environment: "pages", entries: [entry] })],
      [
        "otherConfig",
        producer({
          environment: "ssr",
          config: "vite.b.mjs",
          entries: [entry],
        }),
      ],
    ]);
    const retired = supersedeEarlierReleases(
      state,
      "ssr",
      "vite.config.ts",
      [entry],
      quiet,
    );
    expect(retired.sort()).toEqual([
      "media/badge.svg",
      "media/brand.svg",
      "media/note.txt",
    ]);
    expect(Object.keys(state.producers).sort()).toEqual([
      "otherConfig",
      "otherEnv",
    ]);
  });

  it("leaves parallel producers with disjoint entries alone, whatever their modes", () => {
    const state = stateWith([
      [
        "a",
        producer({
          environment: "ssr",
          mode: "catalog",
          entries: ["src/catalog.ts"],
        }),
      ],
      [
        "b",
        producer({
          environment: "ssr",
          mode: "detail",
          entries: ["src/detail.ts"],
        }),
      ],
    ]);
    const retired = supersedeEarlierReleases(
      state,
      "ssr",
      "vite.config.ts",
      ["src/cover.ts"],
      quiet,
    );
    expect(retired).toEqual([]);
    expect(Object.keys(state.producers).sort()).toEqual(["a", "b"]);
  });

  it("never touches the producer's own record", () => {
    const key = producerKey("ssr", "vite.config.ts", ["src/a.ts"]);
    const state = stateWith([
      [key, producer({ environment: "ssr", entries: ["src/a.ts"] })],
    ]);
    const retired = supersedeEarlierReleases(
      state,
      "ssr",
      "vite.config.ts",
      ["src/a.ts"],
      quiet,
    );
    expect(retired).toEqual([]);
    expect(Object.keys(state.producers)).toEqual([key]);
  });

  it("supersedes an overlapping entry set", () => {
    const state = stateWith([
      [
        "joint",
        producer({
          environment: "ssr",
          entries: ["src/a.ts", "src/b.ts"],
          deployed: ["media/joint.svg"],
        }),
      ],
    ]);
    const retired = supersedeEarlierReleases(
      state,
      "ssr",
      "vite.config.ts",
      ["src/a.ts"],
      quiet,
    );
    expect(retired).toEqual(["media/joint.svg"]);
    expect(Object.keys(state.producers)).toEqual([]);
  });

  it("supersedes a record without entries, which cannot be told apart", () => {
    const state = stateWith([
      [
        "stylesheet",
        producer({
          environment: "ssr",
          entries: [],
          deployed: ["media/old.svg"],
        }),
      ],
    ]);
    const retired = supersedeEarlierReleases(
      state,
      "ssr",
      "vite.config.ts",
      ["src/a.ts"],
      quiet,
    );
    expect(retired).toEqual(["media/old.svg"]);
    expect(Object.keys(state.producers)).toEqual([]);
  });
});
