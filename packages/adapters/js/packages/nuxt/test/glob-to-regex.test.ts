import { describe, it, expect } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import {
  globToRegex,
  literalPathToRegex,
  routePatternToRegex,
} from "../src/glob-to-regex.js";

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

describe("literalPathToRegex", () => {
  it.each([
    ["/stars/file*.html", "^/stars/file\\*\\.html$"],
    ["/blog/*", "^/blog/\\*$"],
    ["/docs/**", "^/docs/\\*\\*$"],
    ["/wiki/M*A*S*H", "^/wiki/M\\*A\\*S\\*H$"],
    ["/reports/:name", "^/reports/:name$"],
    ["/", "^/$"],
  ])("escapes %s to %s", (path, expected) => {
    expect(literalPathToRegex(path)).toBe(expected);
  });

  it.each([
    ["/stars/file*.html", ["/stars/file-extra.html", "/stars/file.html"]],
    ["/blog/c*", ["/blog/c", "/blog/cats"]],
    ["/blog/*", ["/blog/", "/blog/post"]],
    ["/wiki/M*A*S*H", ["/wiki/MASH", "/wiki/MxAyySzH"]],
    ["/docs/**", ["/docs", "/docs/", "/docs/a", "/docs/a/b"]],
    ["/**", ["/", "/a", "/a/b"]],
    ["/a.b", ["/aXb"]],
    ["/a+b", ["/ab", "/aab"]],
    ["/a?b", ["/b", "/ab"]],
    ["/a(b)c", ["/abc"]],
    ["/a[b]c", ["/abc"]],
    ["/a{2}", ["/aa"]],
    ["/a|b", ["/a", "/b"]],
    ["/a^b$c", ["/abc"]],
    ["/a\\d", ["/a1"]],
    ["/reports/:name", ["/reports/other"]],
    ["/caf\u00e9/\u{1F600}", ["/cafe/\u{1F600}"]],
  ])("matches %s and nothing next to it", (path, neighbours) => {
    const source = literalPathToRegex(path);
    expect(() => assertValidRegex(source)).not.toThrow();
    expect(new RegExp(source).test(path)).toBe(true);
    for (const neighbour of neighbours) {
      expect(new RegExp(source).test(neighbour), neighbour).toBe(false);
    }
  });

  // The manifest generator compares these strings to drop an exact rule that
  // its prerendered file route replaces.
  it.each([
    "/",
    "/news",
    "/feed/_payload.json",
    "/a.b+c(d)[e]{f}|g^h$i",
    "/release:2026/notes",
  ])("equals the pattern compilers for %s, which has no glob", (path) => {
    expect(literalPathToRegex(path)).toBe(globToRegex(path));
    expect(literalPathToRegex(path)).toBe(routePatternToRegex(path));
  });
});
