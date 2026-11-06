import { describe, it, expect } from "vitest";
import {
  convertRoutePattern,
  validateRouteRegex,
} from "../src/adapter/route_pattern_converter.js";

describe("convertRoutePattern", () => {
  describe("static routes", () => {
    it("converts root path", () => {
      expect(convertRoutePattern("/")).toBe("^/$");
    });

    it("converts simple static path", () => {
      expect(convertRoutePattern("/about")).toBe("^/about$");
    });

    it("converts nested static path", () => {
      expect(convertRoutePattern("/blog/posts")).toBe("^/blog/posts$");
    });

    it("escapes regex special characters in static segments", () => {
      expect(convertRoutePattern("/api/v1.0")).toBe("^/api/v1\\.0$");
      expect(convertRoutePattern("/file+name")).toBe("^/file\\+name$");
      expect(convertRoutePattern("/price$")).toBe("^/price\\$$");
      expect(convertRoutePattern("/test^case")).toBe("^/test\\^case$");
      expect(convertRoutePattern("/a{b}c")).toBe("^/a\\{b\\}c$");
      expect(convertRoutePattern("/a|b")).toBe("^/a\\|b$");
    });
  });

  describe("[param] segments", () => {
    it("converts single param", () => {
      expect(convertRoutePattern("/blog/[slug]")).toBe("^/blog/([^/]+)$");
    });

    it("converts multiple params", () => {
      expect(convertRoutePattern("/[org]/[repo]")).toBe("^/([^/]+)/([^/]+)$");
    });

    it("converts param with surrounding static segments", () => {
      expect(convertRoutePattern("/blog/[slug]/comments")).toBe(
        "^/blog/([^/]+)/comments$",
      );
    });
  });

  describe("[...rest] segments", () => {
    it("converts rest param", () => {
      expect(convertRoutePattern("/files/[...path]")).toBe("^/files/(.+)$");
    });

    it("converts rest param at root level", () => {
      expect(convertRoutePattern("/[...rest]")).toBe("^/(.+)$");
    });
  });

  describe("[[optional]] segments", () => {
    it("converts optional param after static segment", () => {
      expect(convertRoutePattern("/blog/[[slug]]")).toBe(
        "^/blog(?:/([^/]+))?$",
      );
    });

    it("converts optional param at root level", () => {
      const pattern = convertRoutePattern("/[[lang]]");
      expect(pattern).toBe("^/(?:([^/]+))?$");
      const regex = new RegExp(pattern);
      expect(regex.test("/")).toBe(true);
      expect(regex.test("/en")).toBe(true);
      expect(regex.test("/en/about")).toBe(false);
    });

    it("converts optional param followed by static segment", () => {
      const pattern = convertRoutePattern("/[[lang]]/about");
      expect(pattern).toBe("^(?:/([^/]+))?/about$");
      const regex = new RegExp(pattern);
      expect(regex.test("/about")).toBe(true);
      expect(regex.test("/en/about")).toBe(true);
      expect(regex.test("/en/fr/about")).toBe(false);
    });
  });

  describe("[[...optional_rest]] segments", () => {
    it("converts optional rest param after static segment", () => {
      expect(convertRoutePattern("/files/[[...path]]")).toBe(
        "^/files(?:/(.*))?$",
      );
    });

    it("converts optional rest param at root level", () => {
      const pattern = convertRoutePattern("/[[...rest]]");
      expect(pattern).toBe("^/(?:(.*))?$");
      const regex = new RegExp(pattern);
      expect(regex.test("/")).toBe(true);
      expect(regex.test("/a/b/c")).toBe(true);
    });
  });

  describe("anchoring", () => {
    it("all patterns start with ^ and end with $", () => {
      const patterns = [
        "/",
        "/about",
        "/blog/[slug]",
        "/files/[...path]",
        "/blog/[[slug]]",
        "/files/[[...path]]",
      ];
      for (const route of patterns) {
        const result = convertRoutePattern(route);
        expect(result.startsWith("^")).toBe(true);
        expect(result.endsWith("$")).toBe(true);
      }
    });
  });

  describe("error handling", () => {
    it("throws on mismatched brackets", () => {
      expect(() => convertRoutePattern("/blog/[slug")).toThrow(
        "Mismatched brackets",
      );
      expect(() => convertRoutePattern("/blog/slug]")).toThrow(
        "Mismatched brackets",
      );
    });

    it("throws on improperly nested brackets", () => {
      expect(() => convertRoutePattern("/blog/[a[b]]")).toThrow(
        "Improperly nested brackets",
      );
    });

    it("throws on empty/invalid input", () => {
      expect(() => convertRoutePattern("")).toThrow(
        "must be a non-empty string",
      );
    });
  });
});

describe("validateRouteRegex", () => {
  it("validates a correct regex pattern", () => {
    expect(() => validateRouteRegex("^/about$")).not.toThrow();
    expect(() => validateRouteRegex("^/blog/([^/]+)$")).not.toThrow();
  });

  it("throws on invalid regex pattern", () => {
    expect(() => validateRouteRegex("^/[unclosed$")).toThrow(
      "Regex pattern rejected",
    );
  });
});
