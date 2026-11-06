import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fc from "fast-check";
import https from "node:https";
import { EventEmitter } from "node:events";
import amplifyCacheProvider, {
  sanitizeTags,
  RESET_CACHE_PATH,
} from "../../src/runtime/amplify-cache-provider";

/**
 * Invalidation API mapping and deployment identity
 *
 * For any Invalidate_Options evaluated with deployment-identity environment
 * values present and the data-plane transport mocked (both dimensions map to a
 * single hard ResetCache call, mirroring the @astrojs/netlify provider):
 *  - `options.tags` (string | string[]) and `options.path` are combined into a
 *    single POST to the ResetCache_API path (`/runtime/reset-cache`), whose
 *    `CacheTags` is the sanitized union of the tags and, when present, the
 *    Path_Tag (`astro-path:{path}`).
 *  - the request body carries the deployment-identity fields
 *    `AppName` / `EnvironmentName` / `DeploymentId`.
 *  - neither dimension present, or every derived tag sanitized away, yields no
 *    call and no throw.
 */

const NUM_RUNS = 100;
const PATH_TAG_PREFIX = "astro-path:";

const IDENTITY = {
  project: "my-project",
  environment: "prod",
  deployment: "dep-123",
};

interface CapturedCall {
  pathname: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

let captured: CapturedCall[] = [];

// Mirror of the provider's internal normalizeTags so the expected sanitized
// tag set matches the provider's `sanitizeTags(normalizeTags(options.tags))`.
function normalizeTags(tags: string | string[] | undefined | null): string[] {
  if (tags === undefined || tags === null) {
    return [];
  }
  return Array.isArray(tags) ? tags.slice() : [tags];
}

beforeEach(() => {
  process.env.AMPLIFY_PROJECT_NAME = IDENTITY.project;
  process.env.AMPLIFY_ENVIRONMENT_NAME = IDENTITY.environment;
  process.env.AMPLIFY_CP_DEPLOYMENT_ID = IDENTITY.deployment;
  process.env.AMPLIFY_DP_BASE_URL =
    "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

  captured = [];

  // Intercept the actual data-plane transport (node:https request). The default
  // data-plane base URL is https, so postToDataPlane uses https.request.
  vi.spyOn(https, "request").mockImplementation(
    (url: any, opts: any, cb: any): any => {
      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      let written = "";
      mockReq.write = vi.fn((chunk: any) => {
        written += chunk;
      });
      mockReq.end = vi.fn(() => {
        captured.push({
          pathname: (url as URL).pathname,
          method: opts?.method,
          body: written ? JSON.parse(written) : undefined,
        });
        process.nextTick(() => {
          cb(mockRes);
          process.nextTick(() => mockRes.emit("end"));
        });
      });
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      return mockReq;
    },
  );

  // Keep property-run output clean (the provider logs debug/warn/error).
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AMPLIFY_PROJECT_NAME;
  delete process.env.AMPLIFY_ENVIRONMENT_NAME;
  delete process.env.AMPLIFY_CP_DEPLOYMENT_ID;
  delete process.env.AMPLIFY_DP_BASE_URL;
});

// Tag fragments mix allowed (a-z, A-Z, 0-9, _ - . : /) and disallowed (space,
// #, %, unicode) characters so some tags survive sanitization and some are
// stripped entirely.
const tagChar = fc.constantFrom(
  "a",
  "Z",
  "5",
  "_",
  "-",
  ".",
  ":",
  "/",
  "p",
  " ",
  "#",
  "%",
  "🚀",
  "中",
);
const tagString = fc
  .array(tagChar, { minLength: 0, maxLength: 20 })
  .map((chars) => chars.join(""));

// `undefined` models the absent dimension; a string and a string array model
// the two accepted shapes for options.tags.
const tagsArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant(undefined) },
  { weight: 2, arbitrary: tagString },
  { weight: 2, arbitrary: fc.array(tagString, { minLength: 0, maxLength: 6 }) },
);

const segChar = fc.constantFrom("a", "b", "c", "1", "9", "-", "_", ".");
const segment = fc
  .array(segChar, { minLength: 1, maxLength: 6 })
  .map((chars) => chars.join(""));
const pathString = fc
  .array(segment, { minLength: 1, maxLength: 4 })
  .map((segments) => "/" + segments.join("/"));

const pathArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant(undefined) },
  { weight: 2, arbitrary: pathString },
);

describe("Invalidation API mapping and deployment identity", () => {
  it("combines tags + path into a single ResetCache POST, carries identity, and skips when no sanitized tag remains", async () => {
    await fc.assert(
      fc.asyncProperty(
        tagsArb,
        pathArb,
        async (
          tags: string | string[] | undefined,
          path: string | undefined,
        ) => {
          captured = [];

          const provider = amplifyCacheProvider({});
          await provider.invalidate({ tags, path });

          const hasPath = typeof path === "string" && path.length > 0;
          // Mirror the provider: union of normalized tags + Path_Tag, sanitized
          // together.
          const expectedTags = sanitizeTags([
            ...normalizeTags(tags),
            ...(hasPath ? [`${PATH_TAG_PREFIX}${path}`] : []),
          ]);
          const expectPurge = expectedTags.length > 0;

          const purgeCalls = captured.filter((c) =>
            c.pathname.endsWith(RESET_CACHE_PATH),
          );

          // At most a single ResetCache call.
          expect(purgeCalls).toHaveLength(expectPurge ? 1 : 0);
          expect(captured).toHaveLength(expectPurge ? 1 : 0);

          if (expectPurge) {
            const { body, method } = purgeCalls[0];
            expect(method).toBe("POST");
            // Sanitized union in CacheTags.
            expect(body?.CacheTags).toEqual(expectedTags);
            // Deployment identity present.
            expect(body?.AppName).toBe(IDENTITY.project);
            expect(body?.EnvironmentName).toBe(IDENTITY.environment);
            expect(body?.DeploymentId).toBe(IDENTITY.deployment);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("routes { tags } to exactly one ResetCache POST", async () => {
    const provider = amplifyCacheProvider({});
    await provider.invalidate({ tags: ["products", "home"] });

    expect(captured).toHaveLength(1);
    expect(captured[0].pathname.endsWith(RESET_CACHE_PATH)).toBe(true);
    expect(captured[0].body?.CacheTags).toEqual(["products", "home"]);
  });

  it("routes { path } to exactly one ResetCache POST carrying the Path_Tag", async () => {
    const provider = amplifyCacheProvider({});
    await provider.invalidate({ path: "/blog/post-1" });

    expect(captured).toHaveLength(1);
    expect(captured[0].pathname.endsWith(RESET_CACHE_PATH)).toBe(true);
    expect(captured[0].body?.CacheTags).toEqual(["astro-path:/blog/post-1"]);
  });

  it("routes { tags, path } to a single ResetCache POST with the combined tags", async () => {
    const provider = amplifyCacheProvider({});
    await provider.invalidate({ tags: "products", path: "/shop" });

    const purge = captured.filter((c) => c.pathname.endsWith(RESET_CACHE_PATH));

    expect(purge).toHaveLength(1);
    expect(captured).toHaveLength(1);
    expect(purge[0].body?.CacheTags).toEqual(["products", "astro-path:/shop"]);
  });

  it("makes no call when neither tags nor path is present", async () => {
    const provider = amplifyCacheProvider({});
    await expect(provider.invalidate({})).resolves.toBeUndefined();
    expect(captured).toHaveLength(0);
  });

  it("makes no call when all tags sanitize away and no path is present", async () => {
    const provider = amplifyCacheProvider({});
    await expect(
      provider.invalidate({ tags: ["###", "   ", "🚀🚀"] }),
    ).resolves.toBeUndefined();
    expect(captured).toHaveLength(0);
  });

  it("includes deployment identity fields in every request body", async () => {
    const provider = amplifyCacheProvider({});
    await provider.invalidate({ tags: ["t"], path: "/p" });

    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.body?.AppName).toBe(IDENTITY.project);
      expect(call.body?.EnvironmentName).toBe(IDENTITY.environment);
      expect(call.body?.DeploymentId).toBe(IDENTITY.deployment);
    }
  });
});
