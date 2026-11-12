import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectAstroVersion,
  UNKNOWN_ASTRO_VERSION,
} from "../src/adapter/astro_version";

/**
 * Unit tests for detectAstroVersion().
 *
 * Detection resolves `astro/package.json` from the app root first (the Astro
 * that launched `astro build` and loaded the integration), then falls back to
 * resolving against the adapter module itself (its declared peer dependency).
 * The app root goes first because an adapter installed via `file:`/`npm link`,
 * or pinned to another copy by a pnpm store, resolves a *different* Astro from
 * its own directory than the one building the app — and gating the cache
 * provider on that version silently disabled Amplify edge ISR. The adapter
 * fallback covers layouts where the app root cannot see Astro at all.
 *
 * Requirements: 2.1, 2.2
 */

const { createRequireMock, original } = vi.hoisted(() => ({
  createRequireMock: vi.fn(),
  original: {
    createRequire:
      undefined as unknown as typeof import("node:module").createRequire,
  },
}));

vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  original.createRequire = actual.createRequire;
  return { ...actual, createRequire: createRequireMock };
});

const tempDirs: string[] = [];

function mkTempDir(prefix = "astro-detect-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Writes a throwaway `package.json` with the given contents and returns its path. */
function writePackageJson(contents: string): string {
  const packageJsonPath = path.join(mkTempDir(), "package.json");
  fs.writeFileSync(packageJsonPath, contents, "utf-8");
  return packageJsonPath;
}

/**
 * Creates `<dir>/node_modules/astro/package.json` declaring `version`, so a
 * REAL Node resolution anchored inside `dir` finds it.
 */
function installFakeAstro(dir: string, version: string): void {
  const pkgDir = path.join(dir, "node_modules", "astro");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "astro", version, main: "index.js" }),
  );
  fs.writeFileSync(path.join(pkgDir, "index.js"), "");
}

/** Makes every `resolve("astro/package.json")` return `packageJsonPath`. */
function stubResolution(packageJsonPath: string): void {
  createRequireMock.mockImplementation(
    () => ({ resolve: () => packageJsonPath }) as any,
  );
}

function useRealCreateRequire(): void {
  createRequireMock.mockImplementation((...args: any[]) =>
    (original.createRequire as any)(...args),
  );
}

describe("detectAstroVersion", () => {
  beforeEach(() => {
    // restoreAllMocks restores spies only; the hoisted vi.fn keeps its call
    // records across tests unless cleared here.
    createRequireMock.mockClear();
    useRealCreateRequire();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  describe("app root anchor", () => {
    it("resolves from the app root first when one is given", () => {
      const appRoot = mkTempDir("astro-app-");
      detectAstroVersion(appRoot);

      expect(createRequireMock).toHaveBeenCalled();
      const anchor = String(createRequireMock.mock.calls[0][0]);
      expect(anchor).toBe(path.join(appRoot, "package.json"));
    });

    it("returns the app's Astro version, not the adapter's, when they differ", () => {
      // The adapter's own resolution (from packages/astro) sees the workspace
      // Astro; the app has a different one installed. The app wins — it is the
      // Astro actually running `astro build`.
      const appRoot = mkTempDir("astro-app-");
      installFakeAstro(appRoot, "99.1.0");

      expect(detectAstroVersion(appRoot)).toBe("99.1.0");
    });

    it("falls back to the adapter anchor when the app root cannot see Astro", () => {
      const appRoot = mkTempDir("astro-app-"); // empty: no node_modules
      const version = detectAstroVersion(appRoot);

      expect(version).not.toBe(UNKNOWN_ASTRO_VERSION);
      expect(version).toMatch(/^\d+\.\d+\.\d+/);
      // Both anchors were consulted, in order.
      const anchors = createRequireMock.mock.calls.map((c) => String(c[0]));
      expect(anchors[0]).toBe(path.join(appRoot, "package.json"));
      expect(anchors[1]).toMatch(/astro_version\.(ts|js)$/);
    });
  });

  describe("resolution from the installed package (no app root)", () => {
    it("resolves against this adapter module", () => {
      detectAstroVersion();

      expect(createRequireMock).toHaveBeenCalled();
      const anchor = String(createRequireMock.mock.calls[0][0]);
      expect(anchor).toMatch(/astro_version\.(ts|js)$/);
    });

    it("returns the version of the Astro resolvable from the adapter", () => {
      const version = detectAstroVersion();

      expect(version).not.toBe(UNKNOWN_ASTRO_VERSION);
      expect(version).toMatch(/^\d+\.\d+\.\d+/);
    });

    it("returns the installed version string verbatim", () => {
      stubResolution(
        writePackageJson(
          JSON.stringify({ name: "astro", version: "8.0.0-beta.3" }),
        ),
      );

      expect(detectAstroVersion()).toBe("8.0.0-beta.3");
    });
  });

  describe("undetectable -> unknown", () => {
    function stubUnresolvable(): void {
      createRequireMock.mockImplementation(
        () =>
          ({
            resolve: () => {
              throw new Error("Cannot find module 'astro/package.json'");
            },
          }) as any,
      );
    }

    it("returns 'unknown' when astro cannot be resolved from any anchor", () => {
      stubUnresolvable();

      expect(detectAstroVersion("/some/app")).toBe(UNKNOWN_ASTRO_VERSION);
      expect(detectAstroVersion()).toBe(UNKNOWN_ASTRO_VERSION);
    });

    it("returns 'unknown' when the resolved package.json declares no version", () => {
      stubResolution(writePackageJson(JSON.stringify({ name: "astro" })));

      expect(detectAstroVersion()).toBe(UNKNOWN_ASTRO_VERSION);
    });

    it("returns 'unknown' when the resolved package.json is malformed", () => {
      stubResolution(writePackageJson("{ not json"));

      expect(detectAstroVersion()).toBe(UNKNOWN_ASTRO_VERSION);
    });

    it("logs a warning when the version cannot be detected", () => {
      const logSpy = vi.spyOn(console, "log");
      stubUnresolvable();

      detectAstroVersion();

      const warned = logSpy.mock.calls.some((call) =>
        String(call[0]).toLowerCase().includes("could not detect"),
      );
      expect(warned).toBe(true);
    });
  });
});
