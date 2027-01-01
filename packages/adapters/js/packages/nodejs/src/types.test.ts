import { describe, it, expect } from "vitest";
import {
  normalizeServers,
  SERVER_NAME_PATTERN,
  RESERVED_SERVER_NAMES,
  DEFAULT_SERVER_NAME,
} from "./types.js";
import type { ServersConfig, NormalizedServer } from "./types.js";

describe("constants", () => {
  it("SERVER_NAME_PATTERN matches lowercase alphanumeric with hyphens starting with letter", () => {
    expect(SERVER_NAME_PATTERN.test("api")).toBe(true);
    expect(SERVER_NAME_PATTERN.test("my-server")).toBe(true);
    expect(SERVER_NAME_PATTERN.test("a1")).toBe(true);
    expect(SERVER_NAME_PATTERN.test("s")).toBe(true);

    expect(SERVER_NAME_PATTERN.test("")).toBe(false);
    expect(SERVER_NAME_PATTERN.test("1abc")).toBe(false);
    expect(SERVER_NAME_PATTERN.test("-abc")).toBe(false);
    expect(SERVER_NAME_PATTERN.test("Abc")).toBe(false);
    expect(SERVER_NAME_PATTERN.test("a_b")).toBe(false);
    expect(SERVER_NAME_PATTERN.test("a b")).toBe(false);
  });

  it("RESERVED_SERVER_NAMES includes middleware", () => {
    expect(RESERVED_SERVER_NAMES).toContain("middleware");
  });

  it("DEFAULT_SERVER_NAME is 'default'", () => {
    expect(DEFAULT_SERVER_NAME).toBe("default");
  });
});

describe("normalizeServers", () => {
  describe("valid declarations", () => {
    it("normalizes a single server with full descriptor", () => {
      const config: ServersConfig = {
        api: { entrypoint: "src/server.ts" },
      };
      const result = normalizeServers(config);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        computeName: "api",
        entrypoint: "src/server.ts",
        routePrefixes: ["/"],
        includePaths: [],
      });
    });

    it("normalizes a server with explicit routes", () => {
      const config: ServersConfig = {
        api: { entrypoint: "src/api.ts", routes: ["/api", "/graphql"] },
      };
      const result = normalizeServers(config);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        computeName: "api",
        entrypoint: "src/api.ts",
        routePrefixes: ["/api", "/graphql"],
        includePaths: [],
      });
    });

    it("normalizes multiple servers", () => {
      const config: ServersConfig = {
        api: { entrypoint: "src/api.ts", routes: ["/api"] },
        web: { entrypoint: "src/web.ts", routes: ["/app"] },
      };
      const result = normalizeServers(config);

      expect(result).toHaveLength(2);
      expect(result.find((s) => s.computeName === "api")).toEqual({
        computeName: "api",
        entrypoint: "src/api.ts",
        routePrefixes: ["/api"],
        includePaths: [],
      });
      expect(result.find((s) => s.computeName === "web")).toEqual({
        computeName: "web",
        entrypoint: "src/web.ts",
        routePrefixes: ["/app"],
        includePaths: [],
      });
    });

    it("defaults omitted routes to routePrefixes ['/']", () => {
      const config: ServersConfig = {
        backend: { entrypoint: "server.js" },
      };
      const result = normalizeServers(config);
      expect(result[0].routePrefixes).toEqual(["/"]);
    });

    it("preserves explicit routes array as routePrefixes", () => {
      const config: ServersConfig = {
        backend: { entrypoint: "server.js", routes: ["/v1", "/v2"] },
      };
      const result = normalizeServers(config);
      expect(result[0].routePrefixes).toEqual(["/v1", "/v2"]);
    });

    it("uses server name as computeName", () => {
      const config: ServersConfig = {
        "my-service": { entrypoint: "index.ts" },
      };
      const result = normalizeServers(config);
      expect(result[0].computeName).toBe("my-service");
    });

    it("accepts the default server name", () => {
      const config: ServersConfig = { default: { entrypoint: "index.ts" } };
      const result = normalizeServers(config);
      expect(result[0].computeName).toBe("default");
    });
  });

  describe("invalid server names", () => {
    it("rejects names starting with a digit", () => {
      expect(() =>
        normalizeServers({ "1server": { entrypoint: "x.ts" } }),
      ).toThrow(/Invalid server name "1server"/);
    });

    it("rejects names with uppercase letters", () => {
      expect(() =>
        normalizeServers({ MyServer: { entrypoint: "x.ts" } }),
      ).toThrow(/Invalid server name "MyServer"/);
    });

    it("rejects names with underscores", () => {
      expect(() =>
        normalizeServers({ my_server: { entrypoint: "x.ts" } }),
      ).toThrow(/Invalid server name "my_server"/);
    });

    it("rejects names starting with a hyphen", () => {
      expect(() =>
        normalizeServers({ "-api": { entrypoint: "x.ts" } }),
      ).toThrow(/Invalid server name "-api"/);
    });

    it("rejects empty names", () => {
      expect(() => normalizeServers({ "": { entrypoint: "x.ts" } })).toThrow(
        /Invalid server name ""/,
      );
    });
  });

  describe("reserved server names", () => {
    it("rejects 'middleware' as a server name", () => {
      expect(() =>
        normalizeServers({ middleware: { entrypoint: "mw.ts" } }),
      ).toThrow(/Invalid server name "middleware".*reserved/);
    });
  });

  describe("invalid entrypoints", () => {
    it.each([
      ["POSIX absolute", "/usr/src/app.ts"],
      ["drive letter with backslash", "C:\\src\\app.ts"],
      ["drive letter with forward slash", "D:/project/server.ts"],
      ["drive-relative (no slash after the colon)", "C:server.ts"],
      ["UNC share", "\\\\server\\share\\server.ts"],
      ["root-relative single backslash", "\\server.ts"],
    ])("rejects a rooted entrypoint: %s", (_label, entrypoint) => {
      expect(() => normalizeServers({ api: { entrypoint } })).toThrow(
        /Server "api".*not a rooted one/,
      );
    });

    it("rejects parent traversal (../)", () => {
      expect(() =>
        normalizeServers({ api: { entrypoint: "../escape.ts" } }),
      ).toThrow(/Server "api".*escapes the project directory/);
    });

    it("rejects nested parent traversal (foo/../../bar)", () => {
      expect(() =>
        normalizeServers({ api: { entrypoint: "foo/../../bar.ts" } }),
      ).toThrow(/Server "api".*escapes the project directory/);
    });

    it("rejects traversal hidden by dot segments (./../../escape.ts)", () => {
      expect(() =>
        normalizeServers({ api: { entrypoint: "./../../escape.ts" } }),
      ).toThrow(/Server "api".*escapes the project directory/);
    });

    it("rejects Windows-style parent traversal (foo\\..\\..\\bar)", () => {
      expect(() =>
        normalizeServers({ api: { entrypoint: "foo\\..\\..\\bar.ts" } }),
      ).toThrow(/Server "api".*escapes the project directory/);
    });

    it("rejects empty entrypoint string", () => {
      expect(() => normalizeServers({ api: { entrypoint: "" } })).toThrow(
        /Server "api".*entrypoint must not be empty/,
      );
    });

    it("rejects whitespace-only entrypoint", () => {
      expect(() => normalizeServers({ api: { entrypoint: "   " } })).toThrow(
        /Server "api".*entrypoint must not be empty/,
      );
    });
  });

  describe("empty config", () => {
    it("rejects config with zero entries", () => {
      expect(() => normalizeServers({})).toThrow(
        /must declare at least one server/,
      );
    });
  });

  describe("windows separators", () => {
    it("normalizes a backslash entrypoint so every layer resolves one path", () => {
      expect(
        normalizeServers({ api: { entrypoint: "dist\\server.js" } })[0]
          .entrypoint,
      ).toBe("dist/server.js");
    });

    it("leaves a forward-slash entrypoint untouched", () => {
      expect(
        normalizeServers({ api: { entrypoint: "dist/server.js" } })[0]
          .entrypoint,
      ).toBe("dist/server.js");
    });

    it.each([
      ["POSIX absolute", "/usr/src/app.js"],
      ["UNC share", "\\\\server\\share\\app.js"],
      ["root-relative backslash", "\\app.js"],
      ["drive with backslash", "C:\\app.js"],
    ])("still rejects a rooted entrypoint after normalizing: %s", (_l, e) => {
      expect(() => normalizeServers({ api: { entrypoint: e } })).toThrow(
        /not a rooted one/,
      );
    });

    it("still rejects backslash traversal after normalizing", () => {
      expect(() =>
        normalizeServers({ api: { entrypoint: "..\\..\\escape.js" } }),
      ).toThrow(/escapes the project directory/);
    });

    it("quotes what the customer wrote, not the normalized form", () => {
      let message = "";
      try {
        normalizeServers({ api: { entrypoint: "C:\\app.js" } });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toContain("C:\\app.js");
    });
  });

  describe("empty route list", () => {
    it("rejects routes: [] rather than packaging an unreachable compute", () => {
      expect(() =>
        normalizeServers({ api: { entrypoint: "api.js", routes: [] } }),
      ).toThrow(/Server "api".*empty list/);
    });

    it("names both remedies", () => {
      let message = "";
      try {
        normalizeServers({ api: { entrypoint: "api.js", routes: [] } });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toContain('"/api"');
      expect(message).toContain("omit");
    });
  });

  describe("include declarations", () => {
    it("normalizes include entries to POSIX separators", () => {
      const config: ServersConfig = {
        api: {
          entrypoint: "server.js",
          include: ["templates\\invoices", "locales/en.json"],
        },
      };
      expect(normalizeServers(config)[0].includePaths).toEqual([
        "templates/invoices",
        "locales/en.json",
      ]);
    });

    it("rejects an include entry that escapes the project", () => {
      const config: ServersConfig = {
        api: { entrypoint: "server.js", include: ["../outside"] },
      };
      expect(() => normalizeServers(config)).toThrow(/escapes the project/);
    });

    it("rejects a rooted include entry", () => {
      const config: ServersConfig = {
        api: { entrypoint: "server.js", include: ["/etc/data"] },
      };
      expect(() => normalizeServers(config)).toThrow(/relative to the project/);
    });

    it("rejects an empty include entry", () => {
      const config: ServersConfig = {
        api: { entrypoint: "server.js", include: [" "] },
      };
      expect(() => normalizeServers(config)).toThrow(/must not be empty/);
    });
  });

  describe("type contract", () => {
    it("NormalizedServer has exact planned shape", () => {
      const config: ServersConfig = { api: { entrypoint: "server.js" } };
      const result = normalizeServers(config);
      const server: NormalizedServer = result[0];

      const keys = Object.keys(server).sort();
      expect(keys).toEqual([
        "computeName",
        "entrypoint",
        "includePaths",
        "routePrefixes",
      ]);
    });

    it("maps declaration 'routes' to normalized 'routePrefixes' without mutation", () => {
      const inputRoutes = ["/api", "/health"];
      const config: ServersConfig = {
        api: { entrypoint: "server.js", routes: inputRoutes },
      };
      const result = normalizeServers(config);

      expect(result[0].routePrefixes).toEqual(["/api", "/health"]);
      expect(result[0].routePrefixes).not.toBe(inputRoutes);
    });

    it("does not accept string shorthand at runtime", () => {
      const config = { api: "server.js" } as unknown as ServersConfig;
      expect(() => normalizeServers(config)).toThrow();
    });
  });
});
