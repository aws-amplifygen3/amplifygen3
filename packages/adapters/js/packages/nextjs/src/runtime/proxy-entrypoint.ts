import {
  restoreForwardedHost,
  startProxy,
} from "@aws-amplifygen3/nodejs-server-runtime";

// Next builds request URLs from Host (trustHostHeader), so the viewer's host
// has to be back on the request before Next reads it.
restoreForwardedHost();

startProxy({
  serverEntry: "./server.cjs",
  moduleSystem: "cjs",
  envMapping: { host: "HOSTNAME", port: "PORT" },
  // Next's standalone server registers its own SIGTERM handler unless this
  // is set. Since Next 16 that handler calls process.exit(143) by design
  // ("signal-based exit code"), which the hosting platform records as a
  // FAILED shutdown on every shutdown. Signal lifecycle belongs to the
  // runtime proxy: its draining handler exits 0 within the grace period.
  extraEnv: { NEXT_MANUAL_SIG_HANDLE: "1" },
  logPrefix: "[nextjs]",
}).catch((err) => {
  process.stderr.write(
    `[nextjs] Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
