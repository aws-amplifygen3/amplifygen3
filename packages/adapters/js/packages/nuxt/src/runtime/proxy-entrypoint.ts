/**
 * Nuxt compute entrypoint for the hosting runtime.
 *
 * Structure is deliberate and load-bearing:
 *
 * 1. NO static imports. Rollup would turn them into chunk imports that
 *    evaluate BEFORE this module's body — including all of nitro — leaving
 *    the whole framework init uncovered by a SIGTERM handler. A SIGTERM in
 *    that window terminates the process via the default disposition
 *    (exit 143 = 128 + 15), which hosting runtimes report as an unclean
 *    shutdown.
 * 2. The SIGTERM handler is registered FIRST, synchronously, then nitro and
 *    the server are loaded via dynamic import (a code-split boundary rollup
 *    respects).
 * 3. Top-level await keeps module evaluation blocked on the framework's
 *    listen(), so the server is accepting connections as early as possible
 *    after the process starts.
 *
 * NOTE: this file is compiled by the application's nitro/rollup build, which
 * parses node_modules files WITHOUT a TypeScript transform. It must contain
 * no TS-only syntax — no type annotations, no `satisfies`, no enums. Plain
 * JavaScript that happens to live in a .ts file.
 */

// Phase 1: minimal exit-0 handler, before ANY framework code runs. An
// init-window spindown exits 0 (clean) instead of dying to the default
// disposition. Replaced by the draining handler below once listening.
// `on`, not `once`: a `once` handler is gone after the first SIGTERM,
// restoring the default disposition — a repeat SIGTERM would exit 143.
const earlySigtermExit = () => {
  process.exit(0);
};
process.on("SIGTERM", earlySigtermExit);

const [
  { createServer },
  { useNitroApp },
  { toNodeListener },
  { resolveListenAddress },
] = await Promise.all([
  import("node:http"),
  import("nitropack/runtime"),
  import("h3"),
  import("./listen-address"),
]);

const app = useNitroApp();
const { host, port } = resolveListenAddress(process.env);

const server = createServer(toNodeListener(app.h3App));

server.listen(port, host, () => {
  console.log(`[nuxt] Server listening on http://${host}:${port}`);
});

// Phase 2: draining handler. Hosting runtimes force-kill (SIGKILL) a process
// that outlives their shutdown window after SIGTERM, so exit within a short
// grace period even if keep-alive sockets keep close() from completing.
process.on("SIGTERM", () => {
  const deadline = setTimeout(() => process.exit(0), 500);
  server.close(() => {
    clearTimeout(deadline);
    process.exit(0);
  });
  // Node ≥18.2: drop idle keep-alive connections so close() can complete.
  server.closeIdleConnections?.();
});

// Remove the phase-1 handler only AFTER the draining handler above is
// registered, so there is never a window with no SIGTERM handler.
process.removeListener("SIGTERM", earlySigtermExit);
