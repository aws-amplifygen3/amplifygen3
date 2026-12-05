/**
 * How the CLI reports a failed build.
 *
 * The project's own build (`next build`, or `npm run build` on the OpenNext
 * path) runs with inherited stdio, so the framework's error is already on the
 * terminal when the adapter's handler runs. The adapter's stack trace adds
 * nothing to it, and its frames name bundled dependencies that are not the
 * reader's concern. So the default is the message alone; the stack is for
 * `--verbose` or `AMPLIFY_ADAPTER_DEBUG`, when an adapter bug rather than the
 * app is suspected.
 */
export const DEBUG_ENV = "AMPLIFY_ADAPTER_DEBUG";

export function wantsStack(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (argv.includes("--verbose")) return true;
  const value = env[DEBUG_ENV];
  return value !== undefined && value !== "" && value !== "0";
}

export function renderFailure(error: unknown, verbose: boolean): string {
  if (!(error instanceof Error)) return `Build failed: ${String(error)}`;
  if (verbose && error.stack) return `Build failed: ${error.stack}`;
  return `Build failed: ${error.message}`;
}
