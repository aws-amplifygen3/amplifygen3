import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";

vi.mock("child_process", () => ({ execSync: vi.fn() }));

import { execSync } from "child_process";
import {
  DEFAULT_BUNDLER,
  nextBuildCommand,
  nextBuildScript,
  scaffoldFixture,
  type Bundler,
} from "./helpers/scaffold-fixture";
import {
  createNextjsAdapterFrameworkConfig,
  nextjsAdapterFrameworkConfig,
} from "./framework-config";

const execSyncMock = vi.mocked(execSync);

function capturedCommands(): string[] {
  return execSyncMock.mock.calls.map(([command]) => String(command));
}

describe("next build command bundler selector", () => {
  beforeEach(() => {
    execSyncMock.mockReset();
    execSyncMock.mockReturnValue(Buffer.from(""));
  });

  describe("nextBuildScript / nextBuildCommand", () => {
    it("emits --webpack for the webpack bundler", () => {
      expect(nextBuildScript("webpack")).toBe("next build --webpack");
      expect(nextBuildCommand("webpack")).toBe("npx next build --webpack");
    });

    it("omits --webpack for the turbopack bundler", () => {
      expect(nextBuildScript("turbopack")).toBe("next build");
      expect(nextBuildCommand("turbopack")).toBe("npx next build");
    });

    it("defaults to turbopack, matching the Next 16.3 default", () => {
      expect(DEFAULT_BUNDLER).toBe("turbopack");
      expect(nextBuildScript()).toBe(nextBuildScript("turbopack"));
      expect(nextBuildCommand()).toBe(nextBuildCommand("turbopack"));
      expect(nextBuildCommand()).not.toContain("--webpack");
    });

    it("never passes an explicit --turbopack flag", () => {
      for (const bundler of ["turbopack", "webpack"] as const) {
        expect(nextBuildCommand(bundler)).not.toContain("--turbopack");
      }
    });

    it("throws on an out-of-union bundler instead of falling back", () => {
      const invalid = "rollup" as unknown as Bundler;

      expect(() => nextBuildScript(invalid)).toThrow(/rollup/);
      expect(() => nextBuildCommand(invalid)).toThrow(
        /expected "turbopack" or "webpack"/,
      );

      // @ts-expect-error - the Bundler union must reject arbitrary strings
      expect(() => nextBuildScript("rollup")).toThrow();
    });
  });

  describe("createNextjsAdapterFrameworkConfig", () => {
    async function buildCommandFor(bundler?: Bundler): Promise<string> {
      execSyncMock.mockImplementation(() => {
        throw new Error("STOP_AFTER_BUILD");
      });
      const config =
        bundler === undefined
          ? createNextjsAdapterFrameworkConfig()
          : createNextjsAdapterFrameworkConfig(bundler);

      await expect(
        config.transform("/nonexistent-app", "/out"),
      ).rejects.toThrow("STOP_AFTER_BUILD");

      const commands = capturedCommands();
      expect(commands).toHaveLength(1);
      return commands[0];
    }

    it("invokes the build with --webpack for the webpack bundler", async () => {
      expect(await buildCommandFor("webpack")).toBe("npx next build --webpack");
    });

    it("invokes the build without --webpack for turbopack", async () => {
      expect(await buildCommandFor("turbopack")).toBe("npx next build");
    });

    it("invokes the build without --webpack by default", async () => {
      expect(await buildCommandFor()).toBe("npx next build");
    });

    it("leaves the shared nextjsAdapterFrameworkConfig build unflagged", async () => {
      execSyncMock.mockImplementation(() => {
        throw new Error("STOP_AFTER_BUILD");
      });

      await expect(
        nextjsAdapterFrameworkConfig.transform("/nonexistent-app", "/out"),
      ).rejects.toThrow("STOP_AFTER_BUILD");

      expect(capturedCommands()).toEqual(["npx next build"]);
    });
  });

  describe("scaffoldFixture", () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "nextjs-bundler-"));
    });

    afterEach(async () => {
      await fs.remove(tempDir);
    });

    async function scaffoldAndRead(
      bundler?: Bundler,
    ): Promise<{ buildScript: string; commands: string[] }> {
      const appDir =
        bundler === undefined
          ? await scaffoldFixture(tempDir)
          : await scaffoldFixture(tempDir, { bundler });

      const packageJson = await fs.readJson(path.join(appDir, "package.json"));
      return {
        buildScript: packageJson.scripts.build,
        commands: capturedCommands(),
      };
    }

    it("writes a --webpack build script and build command for webpack", async () => {
      const { buildScript, commands } = await scaffoldAndRead("webpack");

      expect(buildScript).toBe("next build --webpack");
      expect(commands).toEqual(["npm install", "npx next build --webpack"]);
    });

    it("writes an unflagged build script and build command for turbopack", async () => {
      const { buildScript, commands } = await scaffoldAndRead("turbopack");

      expect(buildScript).toBe("next build");
      expect(commands).toEqual(["npm install", "npx next build"]);
    });

    it("keeps the pre-existing unflagged behaviour when no bundler is given", async () => {
      const { buildScript, commands } = await scaffoldAndRead();

      expect(buildScript).toBe("next build");
      expect(buildScript).not.toContain("--webpack");
      expect(commands).toEqual(["npm install", "npx next build"]);
    });

    it("does not leak a --turbopack flag into the scaffolded package.json", async () => {
      const { buildScript } = await scaffoldAndRead("turbopack");

      expect(buildScript).not.toContain("--turbopack");
    });
  });
});
