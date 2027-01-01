import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  completeServerPackaging,
  emitAmplifyOutput,
  withholdStaleCompute,
} from "../src/emit.js";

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
let outDir: string;

function write(relativePath: string, content: string) {
  const absolute = path.join(outDir, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-vite-emit-"));
  outDir = path.join(root, "dist");
  write("index.html", "<body>home</body>");
  write("assets/index-DUwU7rsk.js", "js");
  write(".vite/manifest.json", "{}");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("emitAmplifyOutput", () => {
  it("writes a valid static-only .amplify and excludes .vite", async () => {
    const result = await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(["assets/index-DUwU7rsk.js"]),
    });

    expect(result.warnings).toEqual([]);
    expect(result.fileCount).toBe(2);
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(root, ".amplify", "deployment-manifest.json"),
        "utf8",
      ),
    );
    expect(manifest.compute).toEqual({});
    expect(manifest.staticAssets).toBe("static");
    expect(manifest.routes.at(-1)).toEqual({
      source: "^/.*$",
      methods: ["GET", "HEAD"],
      target: { kind: "rewrite", targetUri: "/index.html" },
      condition: acceptsHtml,
    });
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "index.html")),
    ).toBe(true);
    expect(fs.existsSync(path.join(root, ".amplify", "static", ".vite"))).toBe(
      false,
    );
  });

  it("places files under the base path and is idempotent", async () => {
    await emitAmplifyOutput({
      root,
      outDir,
      base: "/sub/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(),
    });
    const second = await emitAmplifyOutput({
      root,
      outDir,
      base: "/sub/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(),
    });

    expect(second.fileCount).toBe(2);
    expect(
      fs.existsSync(path.join(root, ".amplify", "static", "sub", "index.html")),
    ).toBe(true);
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(root, ".amplify", "deployment-manifest.json"),
        "utf8",
      ),
    );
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
  });

  it("places a decoded base's files where the origin's decoding lookup finds them", async () => {
    await emitAmplifyOutput({
      root,
      outDir,
      base: "/my app/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(),
    });
    // The origin decodes the canonical `%20` before the file lookup, so the
    // directory on disk carries the raw space.
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "static", "my app", "index.html"),
      ),
    ).toBe(true);
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(root, ".amplify", "deployment-manifest.json"),
        "utf8",
      ),
    );
    expect(manifest.routes[0].source).toBe(
      "^/my%20app/assets/index-DUwU7rsk\\.js$",
    );
  });

  it("refuses an outDir overlapping .amplify before erasing anything", async () => {
    const input = {
      root,
      base: "/",
      assetsDir: "assets",
      appType: "spa" as const,
      immutable: new Set<string>(),
    };
    const inside = path.join(root, ".amplify", "static");
    fs.mkdirSync(inside, { recursive: true });
    fs.writeFileSync(path.join(inside, "index.html"), "built straight here");
    await expect(
      emitAmplifyOutput({ ...input, outDir: inside }),
    ).rejects.toThrow(/outside \.amplify/);
    expect(fs.readFileSync(path.join(inside, "index.html"), "utf8")).toBe(
      "built straight here",
    );
    await expect(emitAmplifyOutput({ ...input, outDir: root })).rejects.toThrow(
      /overlaps/,
    );
  });

  it("splices a server contribution ahead of the static plan", async () => {
    const result = await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(["assets/index-DUwU7rsk.js"]),
      contribute: async (amplifyDir) => {
        const computeDir = path.join(amplifyDir, "compute", "api");
        fs.mkdirSync(computeDir, { recursive: true });
        fs.writeFileSync(path.join(computeDir, "index.js"), "// server");
        return {
          routes: [
            {
              source: "^/api(?:/.*)?$",
              target: { kind: "compute", computeName: "api" },
              fallback: { kind: "compute", computeName: "api" },
            },
          ],
          compute: {
            api: {
              runtime: "NodeJs-24.x",
              directory: "compute/api",
              entrypoint: "index.js",
            },
          },
        };
      },
    });

    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(root, ".amplify", "deployment-manifest.json"),
        "utf8",
      ),
    );
    expect(manifest.routes[0].source).toBe("^/api(?:/.*)?$");
    expect(manifest.routes.at(-1).source).toBe("^/.*$");
    expect(manifest.compute.api.directory).toBe("compute/api");
    expect(
      fs.existsSync(path.join(root, ".amplify", "compute", "api", "index.js")),
    ).toBe(true);
    expect(result.routeCount).toBe(manifest.routes.length);
  });

  it("round-trips a filename the platform canonicalizes", async () => {
    write("br[ack] (1).txt", "bracket");
    const result = await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "mpa",
      immutable: new Set(),
    });
    expect(result.routeCount).toBeGreaterThan(0);
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(root, ".amplify", "deployment-manifest.json"),
        "utf8",
      ),
    );
    expect(manifest.routes).toContainEqual({
      source: "^/br%5Back%5D%20(?:\\(|%28)1(?:\\)|%29)\\.txt$",
      target: {
        kind: "static",
        cacheControl: "public, max-age=0, s-maxage=3600",
      },
    });
  });
});

describe("completeServerPackaging", () => {
  const compute = { kind: "compute", computeName: "api" } as const;
  const contribution = (prefix: string) => async (amplifyDir: string) => {
    const computeDir = path.join(amplifyDir, "compute", "api");
    fs.mkdirSync(computeDir, { recursive: true });
    fs.writeFileSync(path.join(computeDir, "index.js"), "// server");
    return {
      routes: [
        prefix === "/"
          ? { source: "^/.*$", target: compute, fallback: compute }
          : {
              source: `^${prefix}(?:/.*)?$`,
              target: compute,
              fallback: compute,
            },
      ],
      compute: {
        api: {
          runtime: "NodeJs-24.x",
          directory: "compute/api",
          entrypoint: "index.js",
        },
      },
    };
  };
  const manifestPath = () =>
    path.join(root, ".amplify", "deployment-manifest.json");
  const pendingPath = () =>
    path.join(root, ".amplify", "deployment-manifest.pending.json");
  const readManifest = () =>
    JSON.parse(fs.readFileSync(manifestPath(), "utf8"));

  it("withholds the manifest when the server's role changed, until a client replan", async () => {
    await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(),
      contribute: contribution("/api"),
    });
    expect(fs.existsSync(manifestPath())).toBe(true);

    // The declaration moved from ["/api"] to ["/"]. The on-disk spa plan
    // (catch-all rewrite included) would route ahead of the page server.
    const result = await completeServerPackaging({
      root,
      rootCompute: true,
      base: "/",
      contribute: contribution("/"),
    });
    expect(result?.outcome).toBe("needs-client-plan");
    expect(fs.existsSync(manifestPath())).toBe(false);
    expect(fs.existsSync(pendingPath())).toBe(true);

    // Still withheld on a repeat server build.
    const again = await completeServerPackaging({
      root,
      rootCompute: true,
      base: "/",
      contribute: contribution("/"),
    });
    expect(again?.outcome).toBe("needs-client-plan");
    expect(fs.existsSync(manifestPath())).toBe(false);

    // The client build replans and completes.
    await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(),
      rootCompute: true,
      contribute: contribution("/"),
    });
    const manifest = readManifest();
    expect(manifest.routes.at(-1)).toMatchObject({ source: "^/.*$" });
    expect(fs.existsSync(pendingPath())).toBe(false);
  });

  it("withholds instead of packaging a server that cannot start", async () => {
    await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(),
      contribute: contribution("/api"),
    });

    const result = await completeServerPackaging({
      root,
      rootCompute: false,
      base: "/",
      incompleteReason: "statically imports files that do not exist",
      contribute: contribution("/api"),
    });
    expect(result?.outcome).toBe("incomplete");
    expect(fs.existsSync(manifestPath())).toBe(false);
    expect(fs.existsSync(pendingPath())).toBe(true);

    // The next healthy server build completes from the preserved plan.
    const healthy = await completeServerPackaging({
      root,
      rootCompute: false,
      base: "/",
      contribute: contribution("/api"),
    });
    expect(healthy?.outcome).toBe("completed");
    expect(readManifest().routes[0].source).toBe("^/api(?:/.*)?$");
  });

  it("merges server-emitted assets into the static half with exact routes", async () => {
    await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(["assets/index-DUwU7rsk.js"]),
      rootCompute: true,
      contribute: contribution("/"),
    });

    const serverOut = path.join(root, "dist-server");
    fs.mkdirSync(path.join(serverOut, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(serverOut, "assets", "hero-C3yx8qRw.svg"),
      "<svg/>",
    );
    // Also emitted by the client build: must not be copied or re-routed.
    fs.writeFileSync(path.join(serverOut, "assets", "index-DUwU7rsk.js"), "js");

    const result = await completeServerPackaging({
      root,
      rootCompute: true,
      base: "/",
      serverAssets: [
        {
          dir: serverOut,
          files: ["assets/hero-C3yx8qRw.svg", "assets/index-DUwU7rsk.js"],
          immutable: ["assets/hero-C3yx8qRw.svg"],
          base: "/",
        },
      ],
      contribute: contribution("/"),
    });
    expect(result?.outcome).toBe("refreshed");
    expect(result?.addedAssets).toBe(1);
    expect(
      fs.existsSync(
        path.join(root, ".amplify", "static", "assets", "hero-C3yx8qRw.svg"),
      ),
    ).toBe(true);

    const manifest = readManifest();
    const hero = manifest.routes.find(
      (route: { source: string }) =>
        route.source === "^/assets/hero-C3yx8qRw\\.svg$",
    );
    expect(hero.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=31536000, immutable",
    });
    expect(
      manifest.routes.filter(
        (route: { source: string }) =>
          route.source === "^/assets/index-DUwU7rsk\\.js$",
      ),
    ).toHaveLength(1);
    expect(manifest.routes.at(-1).source).toBe("^/.*$");
  });

  it("keeps headers rules ahead of the refreshed contribution", async () => {
    await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(),
      headerRules: [{ path: "/**", headers: { "X-Site": "demo" } }],
      contribute: contribution("/api"),
    });
    expect(readManifest().routes[0]).toMatchObject({
      target: { kind: "headers" },
      headers: { "X-Site": "demo" },
    });

    await completeServerPackaging({
      root,
      rootCompute: false,
      base: "/",
      contribute: contribution("/api"),
    });
    const manifest = readManifest();
    expect(manifest.routes[0]).toMatchObject({
      source: "^/.*$",
      target: { kind: "headers" },
      headers: { "X-Site": "demo" },
    });
    expect(manifest.routes[1].source).toBe("^/api(?:/.*)?$");
  });
});

describe("server-asset ownership across refreshes", () => {
  const compute = { kind: "compute", computeName: "api" } as const;
  const apiContribution = async (amplifyDir: string) => {
    const computeDir = path.join(amplifyDir, "compute", "api");
    fs.mkdirSync(computeDir, { recursive: true });
    fs.writeFileSync(path.join(computeDir, "index.js"), "// server");
    return {
      routes: [
        { source: "^/api(?:/.*)?$", target: compute, fallback: compute },
      ],
      compute: {
        api: {
          runtime: "NodeJs-24.x",
          directory: "compute/api",
          entrypoint: "index.js",
        },
      },
    };
  };
  const staticFile = (relative: string) =>
    path.join(root, ".amplify", "static", relative);
  const readManifest = () =>
    JSON.parse(
      fs.readFileSync(
        path.join(root, ".amplify", "deployment-manifest.json"),
        "utf8",
      ),
    );
  const serverOut = () => path.join(root, "dist-server");
  const writeServerAsset = (relative: string, content: string) => {
    const absolute = path.join(serverOut(), ...relative.split("/"));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  };

  async function emitClient(serverAssets?: {
    files: string[];
    immutable?: string[];
  }) {
    return emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "mpa",
      immutable: new Set(["assets/index-DUwU7rsk.js"]),
      headerRules: [
        { path: "/media/brand.svg", cacheControl: "private, no-store" },
      ],
      serverAssets: serverAssets
        ? [
            {
              outputs: [
                {
                  dir: serverOut(),
                  files: serverAssets.files,
                  immutable: serverAssets.immutable ?? [],
                  base: "/",
                },
              ],
              lastRefresh: 0,
            },
          ]
        : null,
      completeInventory: serverAssets !== undefined,
      contribute: apiContribution,
    });
  }

  async function refresh(options: {
    files: string[];
    immutable?: string[];
    previous: string[];
  }) {
    return completeServerPackaging({
      root,
      rootCompute: false,
      base: "/",
      headerRules: [
        { path: "/media/brand.svg", cacheControl: "private, no-store" },
      ],
      serverAssets: [
        {
          dir: serverOut(),
          files: options.files,
          immutable: options.immutable ?? [],
          base: "/",
        },
      ],
      previousServerAssets: options.previous,
      contribute: apiContribution,
    });
  }

  it("replaces its own stale copy, applies overrides, and retires removed files", async () => {
    writeServerAsset("media/brand.svg", "OLD BYTES");
    writeServerAsset("assets/banner-C3yx8qRw.svg", "<svg>banner</svg>");
    // The client pass merges the earlier server build's files.
    const emitted = await emitClient({
      files: ["media/brand.svg", "assets/banner-C3yx8qRw.svg"],
      immutable: ["assets/banner-C3yx8qRw.svg"],
    });
    expect(emitted.deployedServerAssets.sort()).toEqual([
      "assets/banner-C3yx8qRw.svg",
      "media/brand.svg",
    ]);
    // The file override already applies on the client pass.
    expect(
      readManifest().routes.find(
        (route: { source: string }) => route.source === "^/media/brand\\.svg$",
      ).target.cacheControl,
    ).toBe("private, no-store");

    // The server rebuild changed the SVG and dropped the banner.
    writeServerAsset("media/brand.svg", "NEW BYTES");
    fs.rmSync(path.join(serverOut(), "assets", "banner-C3yx8qRw.svg"));
    const result = await refresh({
      files: ["media/brand.svg"],
      previous: emitted.deployedServerAssets,
    });
    expect(result?.outcome).toBe("refreshed");
    expect(result?.deployedServerAssets).toEqual(["media/brand.svg"]);
    expect(fs.readFileSync(staticFile("media/brand.svg"), "utf8")).toBe(
      "NEW BYTES",
    );
    expect(fs.existsSync(staticFile("assets/banner-C3yx8qRw.svg"))).toBe(false);

    const manifest = readManifest();
    const brandRoutes = manifest.routes.filter((route: { source: string }) =>
      route.source.includes("brand"),
    );
    // Replaced, not duplicated, and still carrying the explicit override
    // instead of the grouped or automatic policy.
    expect(brandRoutes).toHaveLength(1);
    expect(brandRoutes[0].target.cacheControl).toBe("private, no-store");
    expect(
      manifest.routes.some((route: { source: string }) =>
        route.source.includes("banner"),
      ),
    ).toBe(false);
  });

  it("never overwrites or retires a client-emitted file of the same name", async () => {
    // The client owns assets/index-DUwU7rsk.js. A server output lists it too.
    writeServerAsset("assets/index-DUwU7rsk.js", "SERVER BYTES");
    const emitted = await emitClient({
      files: ["assets/index-DUwU7rsk.js"],
    });
    expect(emitted.deployedServerAssets).toEqual([]);
    expect(
      fs.readFileSync(staticFile("assets/index-DUwU7rsk.js"), "utf8"),
    ).toBe("js");

    const result = await refresh({ files: [], previous: [] });
    expect(result?.deployedServerAssets).toEqual([]);
    expect(fs.existsSync(staticFile("assets/index-DUwU7rsk.js"))).toBe(true);
  });

  it("warns about unmatched rules only once the inventory is complete", async () => {
    const incompleteEmit = await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "mpa",
      immutable: new Set(),
      headerRules: [
        { path: "/media/brand.svg", cacheControl: "private, no-store" },
      ],
      completeInventory: false,
      contribute: apiContribution,
    });
    expect(incompleteEmit.warnings).toEqual([]);

    writeServerAsset("media/brand.svg", "BYTES");
    const matched = await refresh({
      files: ["media/brand.svg"],
      previous: [],
    });
    expect(matched?.warnings).toEqual([]);

    const unmatched = await refresh({
      files: [],
      previous: ["media/brand.svg"],
    });
    expect(unmatched?.warnings).toEqual([
      'the cacheControl rule for "/media/brand.svg" matched no deployed file, so it changes nothing',
    ]);
  });
});

describe("withholdStaleCompute", () => {
  it("withholds a manifest whose compute lost its declaration", async () => {
    const computeDirContribution = async (amplifyDir: string) => {
      const computeDir = path.join(amplifyDir, "compute", "api");
      fs.mkdirSync(computeDir, { recursive: true });
      fs.writeFileSync(path.join(computeDir, "index.js"), "// server");
      return {
        routes: [
          {
            source: "^/api(?:/.*)?$",
            target: { kind: "compute", computeName: "api" } as const,
          },
        ],
        compute: {
          api: {
            runtime: "NodeJs-24.x",
            directory: "compute/api",
            entrypoint: "index.js",
          },
        },
      };
    };
    await emitAmplifyOutput({
      root,
      outDir,
      base: "/",
      assetsDir: "assets",
      appType: "spa",
      immutable: new Set(),
      headerRules: [{ path: "/**", headers: { "X-Site": "demo" } }],
      contribute: computeDirContribution,
    });

    expect(await withholdStaleCompute(root)).toBe(true);
    expect(
      fs.existsSync(path.join(root, ".amplify", "deployment-manifest.json")),
    ).toBe(false);
    const pending = JSON.parse(
      fs.readFileSync(
        path.join(root, ".amplify", "deployment-manifest.pending.json"),
        "utf8",
      ),
    );
    expect(pending.routes).toBeNull();
    expect(pending.headersRoutes[0]).toMatchObject({
      target: { kind: "headers" },
    });

    // Nothing left to withhold on a second call, or for a static-only tree.
    expect(await withholdStaleCompute(root)).toBe(false);
  });
});
