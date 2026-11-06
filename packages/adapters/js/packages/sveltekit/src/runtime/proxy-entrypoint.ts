import { startProxy } from "@aws-amplifygen3/nodejs-server-runtime";

try {
  await startProxy({
    serverEntry: "./handler.js",
    moduleSystem: "esm",
    envMapping: { host: "HOST", port: "PORT" },
    logPrefix: "[sveltekit]",
  });
} catch (err) {
  process.stderr.write(
    `[sveltekit] Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
}
