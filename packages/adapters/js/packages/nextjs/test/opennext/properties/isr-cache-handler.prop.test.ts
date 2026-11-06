import { describe, it, expect } from "vitest";

const CacheHandler = require("../../../src/opennext/runtime/isr-cache-handler.cjs");

// Accept-form of the adapter's widened allow-set: the exact canonical
// cache-tag charset accepted by the edge cache and the cache invalidation
// API. Every emitted tag must consist only of these
// chars. Kept in sync with TAG_DISALLOW_PATTERN in isr-cache-handler.cjs #L32,
// which is the strip-form complement of this set.
const VALID_TAG_REGEX = /^[ %a-zA-Z0-9_.:=~/+@!$&()*-]+$/;

describe("Tag emission round-trip", () => {
  const validTagSets = [
    ["product"],
    ["page", "layout", "data"],
    ["a-tag", "b_tag", "c/tag"],
    ["ABC", "def", "GHI123"],
    ["tag/with/slashes", "tag-with-dashes", "tag_with_underscores"],
    Array.from({ length: 10 }, (_, i) => `tag${i}`),
    Array.from({ length: 128 }, (_, i) => `t${i}`),
    ["singleCharA", "singleCharB"],
    ["MixedCase/Path-Name_123"],
  ];

  for (const tags of validTagSets) {
    it(`preserves order and content for [${tags.slice(0, 3).join(", ")}${tags.length > 3 ? "..." : ""}] (${tags.length} tags)`, async () => {
      const handler = new CacheHandler();
      const data = {
        headers: { "x-next-cache-tags": tags.join(",") } as Record<
          string,
          string
        >,
      };

      await handler.set("key", data, {});

      expect(data.headers["x-amplify-cache-tags"]).toBe(tags.join(","));
    });
  }
});

describe("No emission without source tags", () => {
  const headerSets = [
    { "content-type": "text/html" },
    { "content-type": "application/json", "cache-control": "no-store" },
    { "content-type": "text/plain", "x-custom": "value" },
    {},
    { "cache-control": "public, max-age=3600" },
    { "x-other-header": "something" },
  ];

  for (const headers of headerSets) {
    it(`does not add x-amplify-cache-tags when x-next-cache-tags is absent (${JSON.stringify(headers)})`, async () => {
      const handler = new CacheHandler();
      const data = { headers: { ...headers } as Record<string, string> };

      await handler.set("key", data, {});

      expect(data.headers["x-amplify-cache-tags"]).toBeUndefined();
    });
  }
});

describe("Tag count enforcement", () => {
  const tagCounts = [129, 150, 200, 256, 300, 500];

  for (const count of tagCounts) {
    it(`truncates ${count} tags to exactly 128`, async () => {
      const handler = new CacheHandler();
      const tags = Array.from({ length: count }, (_, i) => `tag${i}`);
      const data = {
        headers: { "x-next-cache-tags": tags.join(",") } as Record<
          string,
          string
        >,
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      expect(emitted.length).toBe(128);
      expect(emitted).toEqual(tags.slice(0, 128));
    });
  }
});

describe("Tag length enforcement", () => {
  const tagLengths = [257, 300, 500, 1000];

  for (const length of tagLengths) {
    it(`truncates a tag of length ${length} to exactly 256 chars`, async () => {
      const handler = new CacheHandler();
      const longTag = "a".repeat(length);
      const data = {
        headers: { "x-next-cache-tags": longTag } as Record<string, string>,
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"];
      expect(emitted.length).toBe(256);
      expect(emitted).toBe(longTag.slice(0, 256));
    });
  }

  it("does not truncate a tag of exactly 256 chars", async () => {
    const handler = new CacheHandler();
    const tag = "b".repeat(256);
    const data = {
      headers: { "x-next-cache-tags": tag } as Record<string, string>,
    };

    await handler.set("key", data, {});

    expect(data.headers["x-amplify-cache-tags"]).toBe(tag);
  });

  it("does not truncate a tag shorter than 256 chars", async () => {
    const handler = new CacheHandler();
    const tag = "c".repeat(100);
    const data = {
      headers: { "x-next-cache-tags": tag } as Record<string, string>,
    };

    await handler.set("key", data, {});

    expect(data.headers["x-amplify-cache-tags"]).toBe(tag);
  });
});

describe("Tag character sanitization", () => {
  const inputsWithInvalidChars = [
    ["hello world", "tag!@#"],
    ["special$chars%here"],
    ["emoji😀tag"],
    ["tab\there", "newline\ntag"],
    ["<script>alert</script>"],
    ["tag with spaces"],
    ["dots.in.tag"],
    ["plus+sign", "equals=sign"],
    ["quote'tag", 'double"tag'],
    ["backslash\\tag"],
    ["pipe|tag", "ampersand&tag"],
  ];

  for (const tags of inputsWithInvalidChars) {
    it(`sanitizes [${tags.join(", ")}] to only valid chars`, async () => {
      const handler = new CacheHandler();
      const data = {
        headers: { "x-next-cache-tags": tags.join(",") } as Record<
          string,
          string
        >,
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"];
      if (emitted) {
        const outputTags = emitted.split(",");
        for (const tag of outputTags) {
          expect(tag).toMatch(VALID_TAG_REGEX);
        }
      }
    });
  }
});

describe("Tag deduplication", () => {
  const duplicateSets = [
    ["alpha", "beta", "alpha"],
    ["tag1", "tag1", "tag1"],
    ["a", "b", "c", "a", "b"],
    ["page", "layout", "page", "data", "layout"],
    Array.from({ length: 20 }, (_, i) => `dup${i % 5}`),
  ];

  for (const tags of duplicateSets) {
    it(`deduplicates [${tags.slice(0, 4).join(", ")}${tags.length > 4 ? "..." : ""}]`, async () => {
      const handler = new CacheHandler();
      const data = {
        headers: { "x-next-cache-tags": tags.join(",") } as Record<
          string,
          string
        >,
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"];
      if (emitted) {
        const outputTags = emitted.split(",");
        const uniqueOutput = new Set(outputTags);
        expect(outputTags.length).toBe(uniqueOutput.size);
      }
    });
  }
});

describe("Sanitization idempotence", () => {
  const inputs = [
    ["hello world", "foo!bar"],
    ["special$chars"],
    ["valid-tag", "also_valid", "path/tag"],
    ["emoji😀", "tab\there"],
    ["MiXeD123", "under_score"],
    ["<html>", "a&b"],
    Array.from({ length: 10 }, (_, i) => `test${i}!@#`),
  ];

  for (const tags of inputs) {
    it(`sanitize(sanitize(x)) === sanitize(x) for [${tags.slice(0, 3).join(", ")}${tags.length > 3 ? "..." : ""}]`, async () => {
      const handler = new CacheHandler();

      const data1 = {
        headers: { "x-next-cache-tags": tags.join(",") } as Record<
          string,
          string
        >,
      };
      await handler.set("key", data1, {});
      const firstPass = data1.headers["x-amplify-cache-tags"];

      if (!firstPass) return;

      const data2 = {
        headers: { "x-next-cache-tags": firstPass } as Record<string, string>,
      };
      await handler.set("key", data2, {});
      const secondPass = data2.headers["x-amplify-cache-tags"];

      expect(secondPass).toBe(firstPass);
    });
  }
});

describe("Cache-Control header preservation", () => {
  const cacheControlValues = [
    "public, max-age=31536000, immutable",
    "no-store",
    "private, no-cache",
    "s-maxage=3600, stale-while-revalidate=60",
    "max-age=0, must-revalidate",
    "public",
  ];

  const tagSets = [
    ["page", "layout"],
    ["product/123"],
    Array.from({ length: 5 }, (_, i) => `tag${i}`),
  ];

  for (const cacheControl of cacheControlValues) {
    for (const tags of tagSets) {
      it(`preserves Cache-Control "${cacheControl}" with tags [${tags.slice(0, 2).join(", ")}...]`, async () => {
        const handler = new CacheHandler();
        const data = {
          headers: {
            "Cache-Control": cacheControl,
            "x-next-cache-tags": tags.join(","),
          } as Record<string, string>,
        };

        await handler.set("key", data, {});

        expect(data.headers["Cache-Control"]).toBe(cacheControl);
      });
    }
  }
});
