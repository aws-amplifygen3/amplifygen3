import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const compileOpenNextConfig = vi.fn(async (configPath: string) => ({
  config: { default: {}, source: fs.readFileSync(configPath, "utf8") },
  buildDir: "/tmp/build",
}));
vi.mock("@opennextjs/aws/build/compileConfig.js", () => ({
  compileOpenNextConfig,
}));

const { compileConfig, DEFAULT_OPEN_NEXT_CONFIG } =
  await import("../../src/opennext/utils.js");

// The default config must not end up in the customer's repository: it was
// written to the project root on every build, so `git add -A` committed an
// OpenNext file the customer never wrote.
describe("compileConfig", () => {
  const dirs: string[] = [];
  const appDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "compile-config-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    compileOpenNextConfig.mockClear();
    for (const d of dirs.splice(0))
      fs.rmSync(d, { recursive: true, force: true });
  });

  it("compiles the default from a temporary file and leaves the app untouched", async () => {
    const app = appDir();
    const configPath = path.join(app, "open-next.config.ts");

    const result = await compileConfig(configPath);

    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.readdirSync(app)).toEqual([]);
    const compiledFrom = compileOpenNextConfig.mock.calls[0][0];
    expect(compiledFrom).not.toBe(configPath);
    expect(path.basename(compiledFrom)).toBe("open-next.config.ts");
    expect(fs.existsSync(path.dirname(compiledFrom))).toBe(false); // cleaned up
    expect((result.config as { source: string }).source).toBe(
      DEFAULT_OPEN_NEXT_CONFIG,
    );
  });

  it("uses the app's own config when it exists", async () => {
    const app = appDir();
    const configPath = path.join(app, "open-next.config.ts");
    fs.writeFileSync(
      configPath,
      "export default { default: { custom: true } };",
    );

    const result = await compileConfig(configPath);

    expect(compileOpenNextConfig).toHaveBeenCalledWith(configPath, {
      compileEdge: true,
    });
    expect((result.config as { source: string }).source).toContain("custom");
    expect(fs.readdirSync(app)).toEqual(["open-next.config.ts"]);
  });
});
