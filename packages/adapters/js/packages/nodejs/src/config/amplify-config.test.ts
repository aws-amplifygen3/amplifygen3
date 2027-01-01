import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AmplifyConfigError, readAmplifyConfig } from "./amplify-config.js";

const scratchDirs: string[] = [];

function makeProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "amplify-config-test-"));
  scratchDirs.push(dir);
  return dir;
}

function writeConfig(dir: string, filename: string, contents: string): string {
  const target = path.join(dir, filename);
  writeFileSync(target, contents, "utf8");
  return target;
}

function isReadable(target: string): boolean {
  try {
    readFileSync(target, "utf8");
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("readAmplifyConfig", () => {
  it("(a) parses an amplify.jsonc containing comments and a trailing comma", () => {
    const dir = makeProject();
    const target = writeConfig(
      dir,
      "amplify.jsonc",
      `{
  // the output directory the customer build writes into
  "deploy": { "output_directory": ".amplify", },
  "servers": {
    "api": { "entrypoint": "server.js" },
  },
}
`,
    );

    const result = readAmplifyConfig(dir);

    expect(result.configPath).toBe(target);
    expect(result.outputDirectory).toBe(".amplify");
    expect(result.servers.get("api")).toEqual({ entrypoint: "server.js" });
  });

  it("(b) falls back to amplify.json when amplify.jsonc is absent", () => {
    const dir = makeProject();
    const target = writeConfig(
      dir,
      "amplify.json",
      JSON.stringify({ servers: { api: { entrypoint: "index.js" } } }),
    );

    const result = readAmplifyConfig(dir);

    expect(result.configPath).toBe(target);
    expect(result.servers.get("api")?.entrypoint).toBe("index.js");
  });

  it("(b) prefers amplify.jsonc when both files exist", () => {
    const dir = makeProject();
    const jsonc = writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "from-jsonc.js" } } }`,
    );
    writeConfig(
      dir,
      "amplify.json",
      JSON.stringify({ servers: { api: { entrypoint: "from-json.js" } } }),
    );

    const result = readAmplifyConfig(dir);

    expect(result.configPath).toBe(jsonc);
    expect(result.servers.get("api")?.entrypoint).toBe("from-jsonc.js");
  });

  it("(b) skips a directory named amplify.jsonc and falls back to amplify.json", () => {
    const dir = makeProject();
    mkdirSync(path.join(dir, "amplify.jsonc"));
    const target = writeConfig(
      dir,
      "amplify.json",
      JSON.stringify({ servers: { api: { entrypoint: "index.js" } } }),
    );

    const result = readAmplifyConfig(dir);

    expect(result.configPath).toBe(target);
    expect(result.servers.get("api")?.entrypoint).toBe("index.js");
  });

  it("(c) returns configPath null and an empty server map when no config file exists", () => {
    const dir = makeProject();

    const result = readAmplifyConfig(dir);

    expect(result.configPath).toBeNull();
    expect(result.servers.size).toBe(0);
    expect(result.outputDirectory).toBe(".amplify");
  });

  it("(d) returns an empty server map when the config omits servers", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "deploy": { "output_directory": "out" } }`,
    );

    const result = readAmplifyConfig(dir);

    expect(result.servers.size).toBe(0);
    expect(result.outputDirectory).toBe("out");
  });

  it("(e) returns an empty server map for an explicitly empty servers object", () => {
    const dir = makeProject();
    writeConfig(dir, "amplify.jsonc", `{ "servers": {} }`);

    const result = readAmplifyConfig(dir);

    expect(result.servers.size).toBe(0);
  });

  it("(f) throws naming the server key when a server entry omits entrypoint", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "routes": ["/api"] } } }`,
    );

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/api/);
    expect(() => readAmplifyConfig(dir)).toThrow(/entrypoint/);
  });

  it("(g) throws when entrypoint is an empty string", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "" } } }`,
    );

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/api/);
  });

  it("(g) throws when entrypoint is not a string", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": 42 } } }`,
    );

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/api/);
  });

  it("parses a server's include list and converts separators", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "server.js", "include": ["templates", "locales\\\\fr"] } } }`,
    );

    expect(readAmplifyConfig(dir).servers.get("api")).toEqual({
      entrypoint: "server.js",
      include: ["templates", "locales/fr"],
    });
  });

  it("throws naming the server when include is not an array of strings", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "server.js", "include": "templates" } } }`,
    );

    expect(() => readAmplifyConfig(dir)).toThrow(
      /Invalid "include" for server "api".*expected an array/,
    );
  });

  it("(h) throws with the absolute path, decoded parse-error code, and offset for malformed JSONC", () => {
    const dir = makeProject();
    const target = writeConfig(dir, "amplify.jsonc", `{ "deploy": }`);

    let message = "";
    try {
      readAmplifyConfig(dir);
    } catch (error) {
      if (!(error instanceof AmplifyConfigError)) {
        throw error;
      }
      message = error.message;
    }

    expect(message).toContain(target);
    expect(path.isAbsolute(target)).toBe(true);
    expect(message).toContain("ValueExpected");
    expect(message).toContain("offset 12");
  });

  it("(i) defaults outputDirectory to .amplify when deploy.output_directory is absent", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "s.js" } } }`,
    );

    expect(readAmplifyConfig(dir).outputDirectory).toBe(".amplify");
  });

  it("(i) defaults outputDirectory to .amplify when deploy.output_directory is an empty string", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "deploy": { "output_directory": "" } }`,
    );

    expect(readAmplifyConfig(dir).outputDirectory).toBe(".amplify");
  });

  it("(j) throws when deploy.output_directory is present but not a string", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "deploy": { "output_directory": 123 } }`,
    );

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/output_directory/);
  });

  it("(k) round-trips static_directory into staticDirectory", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "server.js", "static_directory": "public" } } }`,
    );

    expect(readAmplifyConfig(dir).servers.get("api")?.staticDirectory).toBe(
      "public",
    );
  });

  it("(k) throws when static_directory is present but empty", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "server.js", "static_directory": "" } } }`,
    );

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/api/);
  });

  it("(l) accepts a not-yet-built entrypoint such as dist/server.js verbatim", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "dist/server.js" } } }`,
    );

    expect(readAmplifyConfig(dir).servers.get("api")?.entrypoint).toBe(
      "dist/server.js",
    );
  });

  it("(m) throws naming the server key when a server value is a string", () => {
    const dir = makeProject();
    writeConfig(dir, "amplify.jsonc", `{ "servers": { "api": "server.js" } }`);

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/api/);
  });

  it("(m) throws naming the server key when a server value is an array", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": ["server.js"] } }`,
    );

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/api/);
  });

  it("(m) throws naming the server key when a server value is null", () => {
    const dir = makeProject();
    writeConfig(dir, "amplify.jsonc", `{ "servers": { "api": null } }`);

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/api/);
  });

  it("throws when the top-level value is an array rather than an object", () => {
    const dir = makeProject();
    const target = writeConfig(dir, "amplify.jsonc", `[]`);

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(target);
  });

  it("throws when the top-level value is not an object", () => {
    const dir = makeProject();
    writeConfig(dir, "amplify.jsonc", `123`);

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
  });

  it("throws when the config file is empty", () => {
    const dir = makeProject();
    writeConfig(dir, "amplify.jsonc", ``);

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
  });

  it("throws when servers is present but not an object", () => {
    const dir = makeProject();
    writeConfig(dir, "amplify.jsonc", `{ "servers": "api" }`);

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/servers/);
  });

  it("throws when servers is an array", () => {
    const dir = makeProject();
    writeConfig(dir, "amplify.jsonc", `{ "servers": [] }`);

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/servers/);
  });

  it("carries the routes array through unchanged", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "s.js", "routes": ["/api", "/health"] } } }`,
    );

    expect(readAmplifyConfig(dir).servers.get("api")?.routes).toEqual([
      "/api",
      "/health",
    ]);
  });

  it("throws when routes is present but not an array of strings", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "s.js", "routes": [1] } } }`,
    );

    expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
    expect(() => readAmplifyConfig(dir)).toThrow(/api/);
  });

  it("normalizes backslash separators so every consumer resolves one path", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "servers": { "api": { "entrypoint": "dist\\\\server.js", "static_directory": "public\\\\assets" } } }`,
    );

    expect(readAmplifyConfig(dir).servers.get("api")).toEqual({
      entrypoint: "dist/server.js",
      staticDirectory: "public/assets",
    });
  });

  it("exposes AmplifyConfigError with a stable name", () => {
    const dir = makeProject();
    writeConfig(dir, "amplify.jsonc", `{ "servers": { "api": {} } }`);

    try {
      readAmplifyConfig(dir);
      expect.unreachable("readAmplifyConfig should have thrown");
    } catch (error) {
      if (!(error instanceof AmplifyConfigError)) {
        throw error;
      }
      expect(error.name).toBe("AmplifyConfigError");
      expect(error).toBeInstanceOf(Error);
    }
  });

  it("(n) reports a config file that exists but cannot be read as an AmplifyConfigError", () => {
    const dir = makeProject();
    const target = writeConfig(dir, "amplify.jsonc", "{}");
    chmodSync(target, 0o000);
    try {
      if (isReadable(target)) {
        return;
      }
      expect(() => readAmplifyConfig(dir)).toThrow(AmplifyConfigError);
      expect(() => readAmplifyConfig(dir)).toThrow(/Failed to read/);
    } finally {
      chmodSync(target, 0o644);
    }
  });

  it("(o) ignores a deploy.trace key: tracing is a flag, not project config", () => {
    const dir = makeProject();
    writeConfig(
      dir,
      "amplify.jsonc",
      `{ "deploy": { "output_directory": "out", "trace": false } }`,
    );

    // Opting out of tracing is `--no-trace` only. The key is not read, and its
    // presence is not an error: unknown deploy keys are tolerated like any other.
    const result = readAmplifyConfig(dir);

    expect(result.outputDirectory).toBe("out");
    expect("trace" in result).toBe(false);
  });
});
