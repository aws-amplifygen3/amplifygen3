import { describe, expect, it } from "vitest";
import {
  canonicalPath,
  canonicalPathFragment,
  escapeRegex,
  normalizeBase,
} from "../src/canonical-path.js";

describe("canonicalPath", () => {
  it("keeps unreserved and pchar characters literal", () => {
    expect(canonicalPath("/a-b.c_d~e/f!$&'()*+,;=:@g")).toBe(
      "/a-b.c_d~e/f!$&'()*+,;=:@g",
    );
  });

  it("percent-encodes spaces, brackets, quotes and percent with uppercase hex", () => {
    expect(canonicalPath("/pub lic.txt")).toBe("/pub%20lic.txt");
    expect(canonicalPath("/br[ack].txt")).toBe("/br%5Back%5D.txt");
    expect(canonicalPath('/q"uote')).toBe("/q%22uote");
    expect(canonicalPath("/100%.txt")).toBe("/100%25.txt");
    expect(canonicalPath("/a#b?c")).toBe("/a%23b%3Fc");
  });

  it("percent-encodes non-ASCII as UTF-8", () => {
    expect(canonicalPath("/café.html")).toBe("/caf%C3%A9.html");
    expect(canonicalPath("/日本")).toBe("/%E6%97%A5%E6%9C%AC");
  });
});

describe("canonicalPathFragment", () => {
  it("matches both spellings of pchar sub-delims", () => {
    const pattern = new RegExp(`^${canonicalPathFragment("app.v1+x(y).js")}$`);
    expect(pattern.test("app.v1+x(y).js")).toBe(true);
    expect(pattern.test("app.v1%2Bx%28y%29.js")).toBe(true);
    expect(pattern.test("app.v1+x%28y).js")).toBe(true);
    expect(pattern.test("app_v1+x(y).js")).toBe(false);
  });

  it("round-trips through RegExp against the canonical request spelling", () => {
    const pattern = new RegExp(
      `^/${canonicalPathFragment("br[ack] (1).txt")}$`,
    );
    expect(pattern.test("/br%5Back%5D%20(1).txt")).toBe(true);
    expect(pattern.test("/br%5Back%5D%20%281%29.txt")).toBe(true);
    expect(pattern.test("/br[ack] (1).txt")).toBe(false);
  });
});

describe("escapeRegex", () => {
  it("escapes every regex metacharacter", () => {
    const specials = "\\^$.|?*+()[]{}";
    const escaped = escapeRegex(specials);
    expect(new RegExp(`^${escaped}$`).test(specials)).toBe(true);
  });
});

describe("normalizeBase", () => {
  it.each([
    ["/", "/"],
    ["", "/"],
    [".", "/"],
    ["./", "/"],
    ["/sub", "/sub/"],
    ["/sub/", "/sub/"],
    ["/deep/path", "/deep/path/"],
    ["https://cdn.example.com/app/", "/app/"],
    ["https://cdn.example.com", "/"],
    ["http://cdn.example.com/x", "/x/"],
    ["//cdn.example.com/assets-v1/", "/assets-v1/"],
    ["//cdn.example.com", "/"],
  ])("%j -> %j", (raw, expected) => {
    expect(normalizeBase(raw)).toBe(expected);
  });

  it("decodes percent-escapes, the spelling Vite uses verbatim in URLs", () => {
    expect(normalizeBase("/my%20app/")).toBe("/my app/");
    expect(normalizeBase("/caf%C3%A9/")).toBe("/café/");
    expect(normalizeBase("/w%28x%29/")).toBe("/w(x)/");
    expect(normalizeBase("/100%25/")).toBe("/100%/");
  });

  it("leaves undecodable or slash-encoding escapes alone", () => {
    expect(normalizeBase("/100%zz/")).toBe("/100%zz/");
    expect(normalizeBase("/bad%C3/")).toBe("/bad%C3/");
    expect(normalizeBase("/a%2Fb/")).toBe("/a%2Fb/");
  });
});
