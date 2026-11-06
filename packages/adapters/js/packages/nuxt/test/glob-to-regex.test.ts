import { describe, it, expect } from "vitest";
import { globToRegex } from "../src/glob-to-regex.js";

describe("globToRegex", () => {
  describe("anchoring", () => {
    it("should anchor output with ^ prefix and $ suffix", () => {
      const result = globToRegex("/foo");
      expect(result).toMatch(/^\^/);
      expect(result).toMatch(/\$$/);
    });

    it("should anchor an empty string", () => {
      expect(globToRegex("")).toBe("^$");
    });
  });

  describe("** conversion", () => {
    it("should convert ** to .*", () => {
      const result = globToRegex("**");
      expect(result).toBe("^.*$");
    });

    it("should convert ** within a path to (/.*)? when trailing", () => {
      const result = globToRegex("/api/**");
      expect(result).toBe("^/api(/.*)?$");
    });
  });

  describe("* conversion", () => {
    it("should convert * to [^/]*", () => {
      const result = globToRegex("*");
      expect(result).toBe("^[^/]*$");
    });

    it("should convert * within a path to [^/]*", () => {
      const result = globToRegex("/blog/*");
      expect(result).toBe("^/blog/[^/]*$");
    });
  });

  describe("** before * handling", () => {
    it("should handle ** and * in the same pattern", () => {
      const result = globToRegex("/**/foo/*");
      expect(result).toBe("^(/.*)?/foo/[^/]*$");
    });
  });

  describe("special character escaping", () => {
    it("should escape dots", () => {
      const result = globToRegex("/file.txt");
      expect(result).toBe("^/file\\.txt$");
    });

    it("should escape +", () => {
      const result = globToRegex("/a+b");
      expect(result).toBe("^/a\\+b$");
    });

    it("should escape ?", () => {
      const result = globToRegex("/a?b");
      expect(result).toBe("^/a\\?b$");
    });

    it("should escape ^", () => {
      const result = globToRegex("/a^b");
      expect(result).toBe("^/a\\^b$");
    });

    it("should escape $", () => {
      const result = globToRegex("/a$b");
      expect(result).toBe("^/a\\$b$");
    });

    it("should escape curly braces", () => {
      const result = globToRegex("/a{b}c");
      expect(result).toBe("^/a\\{b\\}c$");
    });

    it("should escape parentheses", () => {
      const result = globToRegex("/a(b)c");
      expect(result).toBe("^/a\\(b\\)c$");
    });

    it("should escape pipe", () => {
      const result = globToRegex("/a|b");
      expect(result).toBe("^/a\\|b$");
    });

    it("should escape square brackets", () => {
      const result = globToRegex("/a[b]c");
      expect(result).toBe("^/a\\[b\\]c$");
    });

    it("should escape backslash", () => {
      const result = globToRegex("/a\\b");
      expect(result).toBe("^/a\\\\b$");
    });
  });

  describe("real-world Nitro patterns", () => {
    it("should convert /api/**", () => {
      const result = globToRegex("/api/**");
      expect(result).toBe("^/api(/.*)?$");
      expect(new RegExp(result).test("/api")).toBe(true);
      expect(new RegExp(result).test("/api/users")).toBe(true);
      expect(new RegExp(result).test("/api/users/123")).toBe(true);
      expect(new RegExp(result).test("/other")).toBe(false);
    });

    it("should convert /blog/*", () => {
      const result = globToRegex("/blog/*");
      expect(result).toBe("^/blog/[^/]*$");
      expect(new RegExp(result).test("/blog/my-post")).toBe(true);
      expect(new RegExp(result).test("/blog/my-post/comments")).toBe(false);
    });

    it("should convert /_nuxt/**", () => {
      const result = globToRegex("/_nuxt/**");
      expect(result).toBe("^/_nuxt(/.*)?$");
      expect(new RegExp(result).test("/_nuxt")).toBe(true);
      expect(new RegExp(result).test("/_nuxt/entry.abc123.js")).toBe(true);
      expect(new RegExp(result).test("/_nuxt/chunks/deep/file.js")).toBe(true);
    });

    it("should convert /assets/*.css", () => {
      const result = globToRegex("/assets/*.css");
      expect(result).toBe("^/assets/[^/]*\\.css$");
      expect(new RegExp(result).test("/assets/style.css")).toBe(true);
      expect(new RegExp(result).test("/assets/deep/style.css")).toBe(false);
    });
  });
});
