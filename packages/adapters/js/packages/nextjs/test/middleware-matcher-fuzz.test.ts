import { writeFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import {
  loadGetMiddlewareMatchers,
  runMatcherFuzz,
} from "./helpers/matcher-fuzz.js";

const getMiddlewareMatchers = loadGetMiddlewareMatchers();

const SHAPES_PER_CONFIG = Number(process.env.MATCHER_FUZZ_SHAPES ?? 80);
const PATHS_PER_SHAPE = Number(process.env.MATCHER_FUZZ_PATHS ?? 150);
const SEED = Number(process.env.MATCHER_FUZZ_SEED ?? 20260101);

describe.skipIf(getMiddlewareMatchers === null)(
  "localized middleware matchers against Next's own matcher regexes",
  () => {
    it(
      "never match fewer paths than Next runs middleware on",
      { timeout: 600_000 },
      () => {
        const localizedSources = new Set<string>();
        const stats = runMatcherFuzz(getMiddlewareMatchers!, {
          seed: SEED,
          shapesPerConfig: SHAPES_PER_CONFIG,
          pathsPerShape: PATHS_PER_SHAPE,
          onLocalized: (localized) => {
            localizedSources.add(localized);
          },
          maxUnderMatches: Number(process.env.MATCHER_FUZZ_MAX_UNDER ?? 50),
        });
        if (process.env.MATCHER_FUZZ_OUT !== undefined) {
          writeFileSync(process.env.MATCHER_FUZZ_OUT, JSON.stringify(stats));
        }
        expect(
          stats.underMatches.map(
            (u) =>
              `${u.localeFalse ? "locale:false" : "ordinary"} ${u.source} path=${u.path} tested=${u.tested}`,
          ),
        ).toEqual([]);
        for (const localized of localizedSources) {
          assertValidRegex(localized);
        }
        expect(stats.shapes).toBeGreaterThan(3000);
        expect(stats.oracleRan).toBeGreaterThan(30000);
      },
    );

    it("flags a localizer that leaves every matcher unchanged", () => {
      const stats = runMatcherFuzz(getMiddlewareMatchers!, {
        seed: SEED,
        shapesPerConfig: 5,
        pathsPerShape: 60,
        localize: (regexSource) => regexSource,
      });
      expect(stats.underMatches.length).toBeGreaterThan(0);
    });
  },
);
