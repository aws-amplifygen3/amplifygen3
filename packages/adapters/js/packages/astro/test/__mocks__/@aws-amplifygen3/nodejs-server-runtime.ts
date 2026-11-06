/**
 * Test mock for @aws-amplifygen3/nodejs-server-runtime.
 * The real module bundles with esbuild; tests use this lightweight stand-in.
 */
import * as fs from "fs";
import * as path from "path";

export async function bundleProxyEntrypoint(options: {
  callerDir: string;
  outfile: string;
  searchPaths?: string[];
  entrypointSource?: string;
}): Promise<void> {
  // Write a minimal stub entrypoint for testing
  const dir = path.dirname(options.outfile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(
    options.outfile,
    '// mock bundled entrypoint\nconsole.log("proxy entrypoint stub");\n',
  );
}

export function startProxy() {
  // no-op for tests
}

export function waitForReady() {
  return Promise.resolve();
}

export function gracefulShutdown() {
  // no-op
}

export function registerShutdownServer() {
  // no-op
}

export function loadServerEntry() {
  // no-op
}
