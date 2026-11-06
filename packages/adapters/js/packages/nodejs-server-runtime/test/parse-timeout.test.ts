import { describe, it, expect, vi, afterEach } from "vitest";
import { parseTimeout } from "../src/parse-timeout.js";

const DEFAULT_MS = 5000;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseTimeout", () => {
  /**
   * Timeout parsing round trip
   */
  describe("Property 5: valid positive integer strings return parsed number", () => {
    it("parses 100 random positive integers correctly", () => {
      for (let i = 0; i < 100; i++) {
        const value = 1 + Math.floor(Math.random() * 100_000);
        const result = parseTimeout(String(value), DEFAULT_MS);
        expect(result).toBe(value);
      }
    });

    it.each(["1", "100", "30000", "60000", "999999"])("parses %j", (input) => {
      expect(parseTimeout(input, DEFAULT_MS)).toBe(Number(input));
    });
  });

  /**
   * Invalid timeout returns default
   */
  describe("Property 6: invalid inputs return default with warning", () => {
    const invalidInputs = [
      "0",
      "-1",
      "-100",
      "3.14",
      "abc",
      "12abc",
      "NaN",
      "Infinity",
    ];

    it.each(invalidInputs)("returns default for invalid input: %j", (input) => {
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const result = parseTimeout(input, DEFAULT_MS);
      expect(result).toBe(DEFAULT_MS);
    });

    it("logs a warning for invalid values", () => {
      const writeSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      parseTimeout("abc", DEFAULT_MS);
      const output = writeSpy.mock.calls.map((c) => c[0]).join("");
      expect(output).toContain("Invalid timeout value");
      expect(output).toContain("abc");
    });

    it("logs a warning with custom prefix for invalid values", () => {
      const writeSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      parseTimeout("abc", DEFAULT_MS, "[my-app]");
      const output = writeSpy.mock.calls.map((c) => c[0]).join("");
      expect(output).toContain("[my-app]");
      expect(output).toContain("Invalid timeout value");
      expect(output).toContain("abc");
    });

    it("logs a warning with default [server] prefix for invalid values", () => {
      const writeSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      parseTimeout("abc", DEFAULT_MS);
      const output = writeSpy.mock.calls.map((c) => c[0]).join("");
      expect(output).toContain("[server]");
      expect(output).toContain("Invalid timeout value");
    });

    it("returns default for 100 random non-positive-integer strings", () => {
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const generators = [
        () => String(-1 * (1 + Math.floor(Math.random() * 1000))),
        () => String(Math.random() * 100),
        () =>
          Array.from({ length: 1 + Math.floor(Math.random() * 10) }, () =>
            String.fromCharCode(97 + Math.floor(Math.random() * 26)),
          ).join(""),
        () => "0",
      ];

      for (let i = 0; i < 100; i++) {
        const gen = generators[i % generators.length];
        const input = gen();
        const parsed = Number(input);
        if (Number.isInteger(parsed) && parsed >= 1) continue;
        expect(parseTimeout(input, DEFAULT_MS)).toBe(DEFAULT_MS);
      }
    });
  });

  describe("defaults", () => {
    it("returns default when envValue is undefined", () => {
      expect(parseTimeout(undefined, 30000)).toBe(30000);
    });

    it("returns default when envValue is empty string", () => {
      expect(parseTimeout("", 30000)).toBe(30000);
    });

    it("uses the provided default value regardless of what it is", () => {
      expect(parseTimeout(undefined, 42)).toBe(42);
      expect(parseTimeout(undefined, 99999)).toBe(99999);
    });
  });
});
