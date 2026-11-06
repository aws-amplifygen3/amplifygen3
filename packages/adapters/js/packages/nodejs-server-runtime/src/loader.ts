import { createRequire } from "node:module";

/**
 * Loads the server entry file using the specified module system.
 * - CJS: uses createRequire to load the entry
 * - ESM: uses dynamic import()
 *
 * Note: This module always runs in an ESM context at runtime (the proxy
 * entrypoint is bundled as ESM by esbuild). The CJS build artifact exists
 * only for TypeScript declaration compatibility.
 */
export async function loadServerEntry(
  serverEntry: string,
  moduleSystem: "cjs" | "esm",
): Promise<void> {
  try {
    if (moduleSystem === "cjs") {
      // @ts-ignore -- import.meta.url is valid at runtime (ESM context);
      // the CJS tsc pass flags it but the CJS output is never executed directly.
      // Using @ts-ignore (not @ts-expect-error) because the ESM pass has no error to expect.
      const require = createRequire(import.meta.url);
      require(serverEntry);
    } else {
      await import(serverEntry);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to load server entry "${serverEntry}" (${moduleSystem}): ${message}`,
    );
  }
}
