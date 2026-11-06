import { startProxy } from "@aws-amplifygen3/nodejs-server-runtime";

/**
 * SSR compute entrypoint for Astro. Loads the standalone node server
 * (./server/entry.mjs), which calls listen() during its own module
 * evaluation. Uses the same startProxy that nuxt and opennext use —
 * one contract, one code path.
 *
 * Top-level await is required: it keeps the entrypoint's module
 * evaluation blocked on loadServerEntry (and therefore astro's listen())
 * rather than deferring it to the next microtask tick via .catch().
 * That microtask gap was enough to lose the cold-start race against
 * the hosting runtime's port probe.
 */
try {
  await startProxy({
    serverEntry: "./server/entry.mjs",
    moduleSystem: "esm",
    envMapping: { host: "HOST", port: "PORT" },
    logPrefix: "[astro]",
  });
} catch (err) {
  process.stderr.write(
    `[astro] Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
}
