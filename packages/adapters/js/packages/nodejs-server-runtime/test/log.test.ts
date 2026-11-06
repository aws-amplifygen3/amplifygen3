import { describe, it, expect, vi, afterEach } from "vitest";
import { log } from "../src/log.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("log", () => {
  /**
   * Log format includes prefix and newline
   */
  describe("Property 1: Log format includes prefix and newline", () => {
    it("includes default [server] prefix and newline in 100 random messages across all levels", () => {
      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      const levels = ["info", "warn", "error"] as const;

      for (let i = 0; i < 100; i++) {
        const level = levels[i % levels.length];
        const message = Array.from(
          { length: Math.floor(Math.random() * 50) },
          () => String.fromCharCode(32 + Math.floor(Math.random() * 95)),
        ).join("");

        log(level, message);

        const spy = level === "error" ? stderrSpy : stdoutSpy;
        const lastCall = spy.mock.calls[spy.mock.calls.length - 1][0] as string;
        expect(lastCall).toContain("[server]");
        expect(lastCall).toContain(message);
        expect(lastCall).toMatch(/\n$/);
      }
    });

    it("includes custom prefix and newline in 100 random messages across all levels", () => {
      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      const levels = ["info", "warn", "error"] as const;
      const customPrefix = "[my-app]";

      for (let i = 0; i < 100; i++) {
        const level = levels[i % levels.length];
        const message = Array.from(
          { length: Math.floor(Math.random() * 50) },
          () => String.fromCharCode(32 + Math.floor(Math.random() * 95)),
        ).join("");

        log(level, message, customPrefix);

        const spy = level === "error" ? stderrSpy : stdoutSpy;
        const lastCall = spy.mock.calls[spy.mock.calls.length - 1][0] as string;
        expect(lastCall).toContain(customPrefix);
        expect(lastCall).toContain(message);
        expect(lastCall).toMatch(/\n$/);
      }
    });
  });

  /**
   * Log routing by level
   */
  describe("Property 2: Log routing by level", () => {
    it("writes info messages to stdout", () => {
      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      log("info", "test info");

      expect(stdoutSpy).toHaveBeenCalledOnce();
      expect(stderrSpy).not.toHaveBeenCalled();
      expect(stdoutSpy.mock.calls[0][0]).toContain("[server] test info");
    });

    it("writes warn messages to stdout", () => {
      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      log("warn", "test warn");

      expect(stdoutSpy).toHaveBeenCalledOnce();
      expect(stderrSpy).not.toHaveBeenCalled();
      expect(stdoutSpy.mock.calls[0][0]).toContain("[server] test warn");
    });

    it("writes error messages to stderr", () => {
      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      log("error", "test error");

      expect(stderrSpy).toHaveBeenCalledOnce();
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(stderrSpy.mock.calls[0][0]).toContain("[server] test error");
    });

    it("routes custom-prefix error to stderr and info/warn to stdout", () => {
      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      log("info", "msg", "[custom]");
      expect(stdoutSpy).toHaveBeenCalledOnce();
      expect(stderrSpy).not.toHaveBeenCalled();

      vi.restoreAllMocks();
      const stdoutSpy2 = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const stderrSpy2 = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      log("error", "msg", "[custom]");
      expect(stderrSpy2).toHaveBeenCalledOnce();
      expect(stdoutSpy2).not.toHaveBeenCalled();
    });
  });
});
