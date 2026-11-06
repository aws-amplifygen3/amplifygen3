import { validate_regex } from "../fancy-regex-wasm/pkg/fancy_regex_wasm.js";

/**
 * Throws when `pattern` does not compile under fancy-regex, the engine the
 * hosting platform evaluates route and matcher sources with. JavaScript's
 * RegExp accepts patterns fancy-regex rejects (and vice versa), so adapters run
 * every emitted regex through this before writing the manifest.
 *
 * Importing this module compiles the engine's WASM synchronously, which is why
 * it is a separate entry point rather than part of the package root.
 */
export function assertValidRegex(pattern: string): void {
  try {
    validate_regex(pattern);
  } catch (err) {
    throw new Error(
      `Regex pattern rejected by Amplify's fancy-regex engine: "${pattern}" — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
