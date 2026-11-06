/**
 * Classification of `@vercel/nft` trace warnings into noise and signal.
 *
 * Tracing Next's server closure on a CLEAN app always produces dozens of
 * warnings (46 against next@16.3.0, 36 against next@16.2.9, measured on real
 * installs). Next's server code deliberately requires optional peers under
 * try/catch (`sharp`'s per-platform binaries, `critters`, `sass`, `webpack`,
 * `@opentelemetry/api`, the unvendored `react-server-dom-*` entrypoints) and
 * builds some specifiers at runtime, and nft reports one warning per
 * unresolvable specifier. Printing all of them verbatim under a "the trace may
 * be incomplete" header made every build look broken and left no way to spot the
 * one warning that mattered.
 *
 * This module has NO nft dependency on purpose: it consumes warning strings, so
 * it is unit-testable without an nft install and can be shared by any caller
 * that has an nft warning set.
 *
 * Failure mode is deliberately one-directional: anything this module does not
 * positively recognize as benign is reported. So an nft message-format change,
 * a new Next optional dependency, or an unexpected warning shape degrades to
 * today's behavior (print it) rather than to silence.
 */

/**
 * nft's placeholder for a path segment it could not evaluate statically
 * (`WILDCARD` in nft's `utils/static-eval.ts`). A specifier containing it came
 * from a computed expression such as
 * `require(`${dir}/server/${name}`)` — nft is reporting that it cannot know the
 * value, not that a package is missing, so no allowlist could ever cover these.
 */
const NFT_WILDCARD = "\x1a";

const RESOLVE_FAILURE = /^Failed to resolve dependency "(.+)":/;
const PARSE_FAILURE = /^Failed to parse (.+) as (?:script|module):/;

/**
 * Bare specifiers Next's server requires optionally, each guarded inside Next
 * itself. Matched exactly, or as the package prefix of a subpath specifier
 * (`react-server-dom-webpack/client`), never as a substring — so a customer
 * package named `my-sass-loader` is not silently swallowed by the `sass` entry.
 *
 * Every entry here is self-correcting: nft only warns when the module is ABSENT,
 * so if a customer installs `@opentelemetry/api` or `sass` the specifier
 * resolves and no warning is produced. Suppressing these therefore cannot hide
 * a "the app uses it but it is missing" case.
 *
 * `sharp` itself is deliberately NOT in this list — see
 * `PLATFORM_VARIANT_PACKAGES`.
 */
interface OptionalDependency {
  /** Package name, matched exactly or as the prefix of a subpath specifier. */
  readonly pkg: string;
  /**
   * How to name this in the one-line summary. Defaults to `pkg`. Set it where
   * the bare package name would not tell a reader what was skipped — `@img`
   * means nothing, "sharp platform binaries" does.
   */
  readonly label?: string;
}

const OPTIONAL_NEXT_DEPENDENCIES: readonly OptionalDependency[] = [
  // Instrumentation: Next probes for it, no-ops without it.
  { pkg: "@opentelemetry/api" },
  // Build-time-only tooling that a prebuilt server never loads.
  { pkg: "critters" },
  { pkg: "sass" },
  { pkg: "webpack" },
  { pkg: "next-rspack" },
  { pkg: "babel-plugin-react-compiler" },
  {
    pkg: "@vercel/turbopack-ecmascript-runtime",
    label: "the Turbopack runtime",
  },
  // Next vendors its own copies under next/dist/compiled/react-server-dom-*;
  // these bare specifiers are the unvendored fallbacks.
  { pkg: "react-server-dom-webpack", label: "react-server-dom-*" },
  { pkg: "react-server-dom-turbopack", label: "react-server-dom-*" },
];

/**
 * Packages that ship one prebuilt native binary per platform, where every
 * platform EXCEPT the build host is expected to be unresolvable. `sharp`'s
 * loader walks all of them (`@img/sharp-darwin-arm64/sharp.node`,
 * `@img/sharp-win32-x64/sharp.node`, …) and nft follows every branch, which is
 * where the bulk of the noise came from — 15+ warnings for one working install.
 *
 * Only the platform-variant SUBPACKAGES are suppressed. A failure to resolve
 * bare `sharp` is left actionable: an app that relies on the built-in image
 * loader without `sharp` installed has a real runtime problem, and that was the
 * reporter's explicit concern ("what if they actually use sharp?").
 */
const PLATFORM_VARIANT_PACKAGES: readonly OptionalDependency[] = [
  // sharp's per-platform binaries and its libvips build-time headers.
  { pkg: "@img", label: "sharp platform binaries" },
  // Next's own native binding, resolved through a computed platform triple.
  { pkg: "@next/swc", label: "the native SWC binding" },
];

/** Summary labels for the benign cases that are not a named package. */
const COMPUTED_SPECIFIER_LABEL = "runtime-built require paths";
const NON_JS_ASSET_LABEL = "non-JavaScript files";

/**
 * File extensions nft cannot parse as JavaScript and never needed to. nft
 * "parses" every emitted file to discover further dependencies, so it reports a
 * parse failure for a license text file or a shared object it pulled into the
 * closure. Those files carry no dependencies to discover, so skipping their
 * analysis loses nothing.
 *
 * A parse failure on a real source extension is NOT covered here: there, lost
 * analysis means lost dependencies, which is exactly the incomplete trace the
 * original header warned about.
 */
const UNPARSEABLE_ASSET_EXTENSIONS: readonly string[] = [
  ".so",
  ".dylib",
  ".dll",
  ".node",
  ".wasm",
  ".md",
  ".txt",
  ".json",
  ".map",
  ".html",
  ".css",
  ".scss",
  ".yml",
  ".yaml",
  ".png",
  ".jpg",
  ".svg",
];

/**
 * Extension-less files that are documentation or metadata by convention, so a
 * parse failure on them is noise. `LICENSE` is the common one: nft emits it
 * alongside a package it traced, then fails to parse it as JS.
 */
const UNPARSEABLE_ASSET_BASENAMES: readonly string[] = [
  "LICENSE",
  "LICENCE",
  "COPYING",
  "NOTICE",
  "README",
  "AUTHORS",
  "CHANGELOG",
];

export interface TraceWarningReport {
  /** Warnings that are expected on a healthy build, de-duplicated. */
  readonly benign: readonly string[];
  /** Warnings a customer may need to act on, de-duplicated. */
  readonly actionable: readonly string[];
  /**
   * Distinct human-readable labels for what the benign warnings were about,
   * most-covered first, so the summary names the examples that explain the most
   * of the count. First-seen order would instead surface whichever warning nft
   * happened to emit first — for next@16.3.0 that is a computed specifier, the
   * single least informative label of the set.
   */
  readonly benignLabels: readonly string[];
  /** Distinct warnings seen, benign + actionable. */
  readonly total: number;
  /** How many duplicate messages were collapsed away. */
  readonly duplicates: number;
}

function basename(filePath: string): string {
  const normalized = filePath.split("\\").join("/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/**
 * The meaningful extension of a file, ignoring trailing numeric version
 * segments. Native libraries are commonly emitted with a soname suffix —
 * `libvips-cpp.so.8.18.3`, `libfoo.dylib.1` — whose last dot-segment is a
 * version, not a type. Reading only the final segment classified those as
 * unknown and printed them, which is exactly the noise being removed.
 */
function extension(filePath: string): string {
  let name = basename(filePath);
  while (/\.\d+$/.test(name)) {
    name = name.slice(0, name.lastIndexOf("."));
  }
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

/**
 * Whether `specifier` is `pkg` itself or a subpath of it. Guards against
 * substring matches: `sass` must not match `node-sass` or `sass-loader`.
 */
function isPackageOrSubpath(specifier: string, pkg: string): boolean {
  return specifier === pkg || specifier.startsWith(`${pkg}/`);
}

/**
 * A short label for why a failed specifier is expected to be unresolvable on a
 * healthy build, or `null` when it is not expected and must be reported.
 *
 * Returning the label rather than a boolean lets the summary name what was
 * skipped ("sharp platform binaries, critters, …") instead of describing it as
 * an opaque category, which is the difference between a line a customer can
 * sanity-check and one they have to trust.
 */
function benignSpecifierLabel(specifier: string): string | null {
  // Computed at runtime: nft is reporting an unknowable value, not a missing
  // package. No allowlist applies, and none could.
  if (specifier.includes(NFT_WILDCARD)) {
    return COMPUTED_SPECIFIER_LABEL;
  }
  const match = [
    ...PLATFORM_VARIANT_PACKAGES,
    ...OPTIONAL_NEXT_DEPENDENCIES,
  ].find((entry) => isPackageOrSubpath(specifier, entry.pkg));
  if (!match) {
    return null;
  }
  return match.label ?? match.pkg;
}

/**
 * Whether a parse failure is on a file that was never JavaScript. Unknown
 * extensions are treated as actionable: an unparsed source file means nft
 * discovered no dependencies from it.
 */
function isBenignParseTarget(filePath: string): boolean {
  const ext = extension(filePath);
  if (ext !== "") {
    return UNPARSEABLE_ASSET_EXTENSIONS.includes(ext);
  }
  const name = basename(filePath).toUpperCase();
  return UNPARSEABLE_ASSET_BASENAMES.some((known) => name.startsWith(known));
}

/**
 * Splits nft warnings into noise and signal, collapsing duplicates.
 *
 * Duplicates are common and meaningless: next@16.3.0 reports
 * `react-server-dom-webpack/client` five times, once per requiring module.
 *
 * Only the first line of each message is kept. nft appends a resolver stack
 * after a newline; the first line already names the specifier or file, which is
 * the actionable part.
 */
export function classifyTraceWarnings(
  messages: Iterable<string>,
): TraceWarningReport {
  const benign = new Set<string>();
  const actionable = new Set<string>();
  // Counted, not just collected, so the summary can lead with the label that
  // accounts for the most warnings. Insertion order breaks ties.
  const labelCounts = new Map<string, number>();
  const countLabel = (label: string) =>
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  let seen = 0;

  for (const message of messages) {
    seen++;
    const summary = message.split("\n")[0].trim();

    const resolveFailure = RESOLVE_FAILURE.exec(summary);
    if (resolveFailure) {
      const label = benignSpecifierLabel(resolveFailure[1]);
      if (label === null) {
        actionable.add(summary);
      } else if (!benign.has(summary)) {
        benign.add(summary);
        countLabel(label);
      }
      continue;
    }

    const parseFailure = PARSE_FAILURE.exec(summary);
    if (parseFailure) {
      if (!isBenignParseTarget(parseFailure[1])) {
        actionable.add(summary);
      } else if (!benign.has(summary)) {
        benign.add(summary);
        countLabel(NON_JS_ASSET_LABEL);
      }
      continue;
    }

    // Unrecognized shape — report it. See the module comment on failure mode.
    actionable.add(summary);
  }

  const total = benign.size + actionable.size;
  return {
    benign: [...benign],
    actionable: [...actionable],
    benignLabels: [...labelCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([label]) => label),
    total,
    duplicates: seen - total,
  };
}

/** How many benign labels to name before collapsing the rest into a count. */
const MAX_SUMMARY_EXAMPLES = 3;

/**
 * Renders a report as the lines to log, most important first, or `[]` when there
 * is nothing worth saying.
 *
 * The wording carries the fix, so it is deliberate:
 *
 *   - Nothing actionable: one line that opens with the action taken ("Ignored"),
 *     states why no action is needed, and NAMES examples. A reader can
 *     sanity-check "sharp platform binaries, critters" against their own app;
 *     they cannot sanity-check a bare count. The word "warning" is avoided
 *     entirely — a clean build should not read as a warning.
 *   - Something actionable: only those are listed, under a header that says what
 *     the consequence would be, with the ignored count still stated so the
 *     numbers reconcile.
 *
 * `verboseEnvVar` is named in the output so a customer chasing a real problem
 * can get the raw list back.
 */
export function formatTraceWarningReport(
  report: TraceWarningReport,
  options: { verbose: boolean; verboseEnvVar: string },
): string[] {
  if (report.total === 0) {
    return [];
  }

  const lines: string[] = [];
  const { benign, actionable, benignLabels } = report;
  const listHint = `Set ${options.verboseEnvVar}=1 to list them.`;

  if (actionable.length === 0) {
    lines.push(
      `Ignored ${describeIgnored(benign.length)} that Next probes for but ` +
        `does not require at runtime${formatExamples(benignLabels)}. ` +
        listHint,
    );
  } else {
    const count = actionable.length;
    lines.push(
      count === 1
        ? "1 trace warning is not a known-optional dependency and may leave a " +
            "module out of the deployed bundle:"
        : `${count} trace warnings are not known-optional dependencies and may ` +
            `leave a module out of the deployed bundle:`,
    );
    for (const warning of actionable) {
      lines.push(`  ${warning}`);
    }
    if (benign.length > 0) {
      lines.push(
        `Separately ignored ${describeIgnored(benign.length)} that Next does ` +
          `not require at runtime${formatExamples(benignLabels)}. ${listHint}`,
      );
    }
  }

  if (options.verbose && benign.length > 0) {
    lines.push(`Ignored as expected (${benign.length}):`);
    for (const warning of benign) {
      lines.push(`  ${warning}`);
    }
  }

  return lines;
}

function describeIgnored(count: number): string {
  return count === 1
    ? "1 unresolved optional dependency"
    : `${count} unresolved optional dependencies`;
}

/**
 * ` (sharp platform binaries, critters, and 4 more)`, or `""` when there is
 * nothing to name. Parenthetical so the sentence reads correctly without it.
 */
function formatExamples(labels: readonly string[]): string {
  if (labels.length === 0) {
    return "";
  }
  const shown = labels.slice(0, MAX_SUMMARY_EXAMPLES);
  const remaining = labels.length - shown.length;
  const suffix = remaining > 0 ? `, and ${remaining} more` : "";
  return ` (${shown.join(", ")}${suffix})`;
}
