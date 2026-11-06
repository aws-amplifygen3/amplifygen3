import { describe, it, expect } from "vitest";
import {
  classifyTraceWarnings,
  formatTraceWarningReport,
} from "../src/trace-warnings.js";

const VERBOSE_ENV = "AMPLIFY_TRACE_WARNINGS";
const OPTIONS = { verbose: false, verboseEnvVar: VERBOSE_ENV };

function resolveFailure(specifier: string): string {
  // nft's exact template (src/node-file-trace.ts maybeEmitDep), including the
  // resolver detail it appends after a newline.
  return `Failed to resolve dependency "${specifier}":\nCannot find module '${specifier}'`;
}

function parseFailure(file: string, as: "script" | "module"): string {
  // nft's exact template (src/analyze.ts).
  return `Failed to parse ${file} as ${as}:\nUnexpected token`;
}

/**
 * Every distinct warning a real `next@16.3.0` server trace produced on a clean
 * app, captured by running nft with this module's own roots and options. This is
 * the ticket's scenario, so it is the fixture the suppression is measured
 * against rather than a hand-written guess.
 */
const NEXT_16_3_CLEAN_BUILD = [
  resolveFailure("\x1a/server/\x1a"),
  resolveFailure("@opentelemetry/api"),
  resolveFailure("\x1a/server/middleware.js"),
  resolveFailure("critters"),
  resolveFailure("@next/swc/native/next-swc.\x1a.node"),
  resolveFailure("@img/sharp-libvips-dev/include"),
  resolveFailure("@img/sharp-libvips-dev/cplusplus"),
  resolveFailure("react-server-dom-turbopack/client"),
  resolveFailure("react-server-dom-turbopack/server"),
  resolveFailure("react-server-dom-turbopack/static"),
  resolveFailure("react-server-dom-webpack/client"),
  resolveFailure("react-server-dom-webpack/server"),
  resolveFailure("react-server-dom-webpack/static"),
  resolveFailure("react-server-dom-webpack/server.node"),
  resolveFailure("\x1a/package.json"),
  resolveFailure("@img/sharp-darwin-arm64/sharp.node"),
  resolveFailure("@img/sharp-darwin-x64/sharp.node"),
  resolveFailure("@img/sharp-linux-arm/sharp.node"),
  resolveFailure("@img/sharp-linux-arm64/sharp.node"),
  resolveFailure("@img/sharp-linux-ppc64/sharp.node"),
  resolveFailure("@img/sharp-linux-riscv64/sharp.node"),
  resolveFailure("@img/sharp-linux-s390x/sharp.node"),
  resolveFailure("@img/sharp-linuxmusl-arm64/sharp.node"),
  resolveFailure("@img/sharp-win32-arm64/sharp.node"),
  resolveFailure("@img/sharp-win32-ia32/sharp.node"),
  resolveFailure("@img/sharp-win32-x64/sharp.node"),
  resolveFailure("@img/sharp-freebsd-wasm32/sharp.node"),
  resolveFailure("@img/sharp-webcontainers-wasm32/sharp.node"),
  resolveFailure("@img/sharp-wasm32/versions"),
  resolveFailure("@img/sharp-libvips-\x1a/package"),
  resolveFailure("next-rspack/rspack-core"),
  resolveFailure("babel-plugin-react-compiler"),
  resolveFailure("webpack"),
  resolveFailure("sass"),
  resolveFailure(
    "@vercel/turbopack-ecmascript-runtime/browser/dev/hmr-client/hmr-client.ts",
  ),
  parseFailure(
    "/app/node_modules/next/dist/compiled/@vercel/nft/LICENSE",
    "script",
  ),
  parseFailure(
    "/app/node_modules/next/dist/compiled/@vercel/nft/LICENSE",
    "module",
  ),
  parseFailure(
    "/app/node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.3",
    "script",
  ),
  parseFailure(
    "/app/node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.3",
    "module",
  ),
];

describe("classifyTraceWarnings", () => {
  it("classifies every warning from a real clean next@16.3.0 trace as benign", () => {
    const report = classifyTraceWarnings(NEXT_16_3_CLEAN_BUILD);

    expect(report.actionable).toEqual([]);
    expect(report.benign.length).toBe(NEXT_16_3_CLEAN_BUILD.length);
  });

  it("collapses the duplicates nft emits for the same specifier", () => {
    // next@16.3.0 reports react-server-dom-webpack/client once per requiring
    // module; five identical lines carry no more information than one.
    const report = classifyTraceWarnings([
      resolveFailure("react-server-dom-webpack/client"),
      resolveFailure("react-server-dom-webpack/client"),
      resolveFailure("react-server-dom-webpack/client"),
      resolveFailure("critters"),
    ]);

    expect(report.total).toBe(2);
    expect(report.duplicates).toBe(2);
  });

  it("keeps a missing customer dependency actionable", () => {
    const report = classifyTraceWarnings([
      resolveFailure("critters"),
      resolveFailure("@my-org/data-client"),
    ]);

    expect(report.actionable).toEqual([
      expect.stringContaining("@my-org/data-client"),
    ]);
  });

  it("keeps bare sharp actionable while suppressing its platform binaries", () => {
    // The reporter's explicit concern: an app relying on the built-in image
    // loader without sharp installed has a real problem, but the 15 other
    // platforms' binaries are never resolvable and are pure noise.
    const report = classifyTraceWarnings([
      resolveFailure("sharp"),
      resolveFailure("@img/sharp-darwin-arm64/sharp.node"),
      resolveFailure("@img/sharp-win32-x64/sharp.node"),
    ]);

    expect(report.actionable).toEqual([expect.stringContaining('"sharp"')]);
    expect(report.benign.length).toBe(2);
  });

  it("does not suppress a package whose name merely contains an allowlisted one", () => {
    const report = classifyTraceWarnings([
      resolveFailure("node-sass"),
      resolveFailure("sass-loader"),
      resolveFailure("webpack-merge"),
      resolveFailure("my-critters-fork"),
    ]);

    expect(report.actionable.length).toBe(4);
    expect(report.benign).toEqual([]);
  });

  it("suppresses parse failures on non-JavaScript assets", () => {
    const report = classifyTraceWarnings([
      parseFailure("/app/node_modules/pkg/LICENSE", "script"),
      parseFailure("/app/node_modules/pkg/README", "module"),
      parseFailure("/app/node_modules/pkg/lib/native.node", "script"),
      parseFailure("/app/node_modules/pkg/lib/libvips.so.8", "module"),
      parseFailure("/app/node_modules/pkg/data.json", "script"),
    ]);

    expect(report.actionable).toEqual([]);
    expect(report.benign.length).toBe(5);
  });

  it("keeps a parse failure on real source actionable", () => {
    // Unparsed source means nft discovered no dependencies from it — the
    // genuinely incomplete trace the original header was warning about.
    const report = classifyTraceWarnings([
      parseFailure("/app/node_modules/pkg/index.js", "module"),
      parseFailure("/app/src/server.mjs", "script"),
    ]);

    expect(report.actionable.length).toBe(2);
    expect(report.benign).toEqual([]);
  });

  it("reports an unrecognized warning shape rather than swallowing it", () => {
    // Guards the failure direction: if nft changes its message format, the
    // classifier must fall back to printing, not to silence.
    const report = classifyTraceWarnings([
      "Some entirely new nft diagnostic we have never seen",
    ]);

    expect(report.actionable.length).toBe(1);
    expect(report.benign).toEqual([]);
  });

  it("keeps only the first line of a multi-line warning", () => {
    const report = classifyTraceWarnings([
      'Failed to resolve dependency "critters":\nCannot find module\n  at Job.resolve',
    ]);

    expect(report.benign).toEqual(['Failed to resolve dependency "critters":']);
  });
});

describe("formatTraceWarningReport", () => {
  it("says nothing when there were no warnings", () => {
    expect(
      formatTraceWarningReport(classifyTraceWarnings([]), OPTIONS),
    ).toEqual([]);
  });

  it("summarizes an all-benign trace in one calm line", () => {
    const lines = formatTraceWarningReport(
      classifyTraceWarnings(NEXT_16_3_CLEAN_BUILD),
      OPTIONS,
    );

    expect(lines.length).toBe(1);
    expect(lines[0]).toContain(
      `Ignored ${NEXT_16_3_CLEAN_BUILD.length} unresolved optional dependencies`,
    );
    expect(lines[0]).toContain(VERBOSE_ENV);
    // The whole point: a healthy build must not read as a warning. Checked on
    // the prose only — the env var name legitimately contains "WARNINGS".
    expect(lines[0]).not.toContain("may be incomplete");
    const prose = lines[0].slice(0, lines[0].indexOf("Set "));
    expect(prose.toLowerCase()).not.toContain("warning");
  });

  it("names concrete examples so the claim is checkable, not just a count", () => {
    const lines = formatTraceWarningReport(
      classifyTraceWarnings(NEXT_16_3_CLEAN_BUILD),
      OPTIONS,
    );

    // Labels, not raw specifiers: "@img" alone would tell a reader nothing.
    expect(lines[0]).toContain("sharp platform binaries");
    expect(lines[0]).toMatch(/and \d+ more\)/);
  });

  it("lists actionable warnings and keeps the ignored count auditable", () => {
    const lines = formatTraceWarningReport(
      classifyTraceWarnings([
        ...NEXT_16_3_CLEAN_BUILD,
        resolveFailure("@my-org/data-client"),
      ]),
      OPTIONS,
    );

    expect(lines[0]).toContain("1 trace warning is not a known-optional");
    expect(lines[1]).toContain("@my-org/data-client");
    const ignored = lines.find((line) => line.includes("Separately ignored"));
    expect(ignored).toContain(
      `${NEXT_16_3_CLEAN_BUILD.length} unresolved optional dependencies`,
    );
    // The noise itself must not be printed alongside the real warning.
    expect(lines.some((line) => line.includes('"critters"'))).toBe(false);
  });

  it("uses plural wording for several actionable warnings", () => {
    const lines = formatTraceWarningReport(
      classifyTraceWarnings([
        resolveFailure("@my-org/data-client"),
        resolveFailure("@my-org/other"),
      ]),
      OPTIONS,
    );

    expect(lines[0]).toContain("2 trace warnings are not known-optional");
  });

  it("prints the ignored warnings when verbose is on", () => {
    const lines = formatTraceWarningReport(
      classifyTraceWarnings([resolveFailure("critters")]),
      { verbose: true, verboseEnvVar: VERBOSE_ENV },
    );

    expect(lines.some((line) => line.includes('"critters"'))).toBe(true);
  });

  it("uses singular wording for a single ignored dependency", () => {
    const lines = formatTraceWarningReport(
      classifyTraceWarnings([resolveFailure("critters")]),
      OPTIONS,
    );

    expect(lines[0]).toContain("Ignored 1 unresolved optional dependency that");
    expect(lines[0]).toContain("(critters)");
  });
});
