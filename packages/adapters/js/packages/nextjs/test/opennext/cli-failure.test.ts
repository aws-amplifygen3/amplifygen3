import { describe, expect, it } from "vitest";
import {
  DEBUG_ENV,
  renderFailure,
  wantsStack,
} from "../../src/opennext/cli-failure.js";

describe("CLI failure output", () => {
  const error = new Error("Command failed: npm run build");

  it("prints the message alone by default", () => {
    const out = renderFailure(error, false);
    expect(out).toBe("Build failed: Command failed: npm run build");
    expect(out).not.toMatch(/\n\s+at /);
  });

  it("prints the stack when asked", () => {
    const out = renderFailure(error, true);
    expect(out).toMatch(
      /^Build failed: Error: Command failed: npm run build\n\s+at /,
    );
  });

  it("renders a non-Error rejection", () => {
    expect(renderFailure("boom", false)).toBe("Build failed: boom");
  });

  it("asks for the stack with --verbose or the debug env var", () => {
    expect(wantsStack([], {})).toBe(false);
    expect(wantsStack(["--verbose"], {})).toBe(true);
    expect(wantsStack([], { [DEBUG_ENV]: "1" })).toBe(true);
    expect(wantsStack([], { [DEBUG_ENV]: "0" })).toBe(false);
    expect(wantsStack([], { [DEBUG_ENV]: "" })).toBe(false);
  });
});
