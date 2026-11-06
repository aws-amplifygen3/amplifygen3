import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fc from "fast-check";
import { EventEmitter } from "node:events";
import https from "node:https";
import amplifyCacheProvider from "../../src/runtime/amplify-cache-provider";

/**
 * Invalidation error tolerance
 *
 * For any data-plane transport failure — a response with status >= 400, a
 * transport-level error event, or a request timeout — `invalidate(options)`
 * SHALL log the error and return without throwing an exception to the caller.
 * The key invariant is that `invalidate` always resolves (never rejects) for
 * every generated failure mode.
 */

const NUM_RUNS = 100;

// Transport failure modes the provider's postToDataPlane rejects on:
//  - "status":  response with statusCode >= 400
//  - "error":   request emits an 'error' event (transport reject)
//  - "timeout": request setTimeout fires and destroys the request
type FailureMode = "status" | "error" | "timeout";

// The current scenario the mocked https.request honors. Set per property run.
let scenario: { mode: FailureMode; statusCode: number } = {
  mode: "status",
  statusCode: 500,
};

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  process.env.AMPLIFY_PROJECT_NAME = "test-project";
  process.env.AMPLIFY_ENVIRONMENT_NAME = "test-env";
  process.env.AMPLIFY_CP_DEPLOYMENT_ID = "test-deployment";
  process.env.AMPLIFY_DP_BASE_URL =
    "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

  // Silence the provider's debug/error/warn output and capture error calls.
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  vi.spyOn(https, "request").mockImplementation(
    (_url: any, _opts: any, cb: any) => {
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn((_ms: number, onTimeout: () => void) => {
        if (scenario.mode === "timeout") {
          process.nextTick(() => onTimeout());
        }
      });
      mockReq.destroy = vi.fn((err?: Error) => {
        if (err) {
          process.nextTick(() => mockReq.emit("error", err));
        }
      });

      if (scenario.mode === "status") {
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = scenario.statusCode;
        mockRes.resume = vi.fn();
        process.nextTick(() => {
          cb(mockRes);
          process.nextTick(() => mockRes.emit("end"));
        });
      } else if (scenario.mode === "error") {
        process.nextTick(() =>
          mockReq.emit("error", new Error("transport failure")),
        );
      }
      // "timeout" is driven by the setTimeout mock above.

      return mockReq;
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AMPLIFY_PROJECT_NAME;
  delete process.env.AMPLIFY_ENVIRONMENT_NAME;
  delete process.env.AMPLIFY_CP_DEPLOYMENT_ID;
  delete process.env.AMPLIFY_DP_BASE_URL;
});

const failureModeArb = fc.constantFrom<FailureMode>(
  "status",
  "error",
  "timeout",
);

// Error status codes >= 400 that postToDataPlane rejects on.
const statusCodeArb = fc.constantFrom(400, 403, 404, 408, 429, 500, 502, 503);

// Valid (sanitization-surviving) tags so a data-plane call is actually attempted.
const validTagChar = fc.constantFrom("a", "b", "c", "1", "2", "-", "_", ":");
const validTag = fc
  .array(validTagChar, { minLength: 1, maxLength: 15 })
  .map((chars) => chars.join(""));

const segmentChar = fc.constantFrom("a", "b", "c", "0", "1", "-", "_");
const segment = fc
  .array(segmentChar, { minLength: 1, maxLength: 8 })
  .map((chars) => chars.join(""));
const validPath = fc
  .array(segment, { minLength: 1, maxLength: 4 })
  .map((segments) => "/" + segments.join("/"));

// Options that always reach the transport: tags only, path only, or both.
const invalidateOptionsArb = fc.oneof(
  fc.record({ tags: fc.array(validTag, { minLength: 1, maxLength: 5 }) }),
  fc.record({ path: validPath }),
  fc.record({
    tags: fc.array(validTag, { minLength: 1, maxLength: 5 }),
    path: validPath,
  }),
);

describe("Invalidation error tolerance", () => {
  it("resolves without throwing for any transport failure (status >= 400, error, timeout)", async () => {
    await fc.assert(
      fc.asyncProperty(
        failureModeArb,
        statusCodeArb,
        invalidateOptionsArb,
        async (mode, statusCode, options) => {
          scenario = { mode, statusCode };
          consoleErrorSpy.mockClear();

          const provider = amplifyCacheProvider({});

          // Invalidate swallows the rejection and resolves to undefined.
          await expect(provider.invalidate(options)).resolves.toBeUndefined();

          // The failure is logged rather than propagated.
          expect(consoleErrorSpy).toHaveBeenCalled();
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("never rejects even when both tag and path invalidation fail", async () => {
    await fc.assert(
      fc.asyncProperty(
        failureModeArb,
        statusCodeArb,
        fc.array(validTag, { minLength: 1, maxLength: 5 }),
        validPath,
        async (mode, statusCode, tags, path) => {
          scenario = { mode, statusCode };

          const provider = amplifyCacheProvider({});
          await expect(
            provider.invalidate({ tags, path }),
          ).resolves.toBeUndefined();
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
