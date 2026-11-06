import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { spawn, type ChildProcess } from "child_process";

import type { HostingManifest, ManagedCompute } from "../types.js";

export interface ComputeProcess {
  readonly process: ChildProcess;
  readonly port: number;
}

export type ComputeLookup =
  | { readonly kind: "running"; readonly compute: ComputeProcess }
  | { readonly kind: "notStarted"; readonly computeName: string }
  | { readonly kind: "unknown"; readonly computeName: string };

export interface ComputeFleet {
  lookup(computeName: string): ComputeLookup;
  shutdown(): void;
}

interface StartableCompute {
  readonly name: string;
  readonly computeDir: string;
  readonly entrypoint: string;
}

interface ReservedPort {
  readonly port: number;
  release(): Promise<void>;
}

function reserveEphemeralPort(): Promise<ReservedPort> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() =>
          reject(new Error("Failed to allocate a compute server port")),
        );
        return;
      }

      resolve({
        port: address.port,
        release: () =>
          new Promise<void>((released, failed) => {
            server.close((err) => (err ? failed(err) : released()));
          }),
      });
    });
  });
}

// Every port is reserved simultaneously before any is released, so the OS
// cannot hand the same ephemeral port to two computes. Releasing earlier would
// let the second reservation reuse the first port.
async function allocateDistinctPorts(count: number): Promise<number[]> {
  const reservations = await Promise.all(
    Array.from({ length: count }, () => reserveEphemeralPort()),
  );
  const ports = reservations.map((reservation) => reservation.port);
  await Promise.all(reservations.map((reservation) => reservation.release()));
  return ports;
}

function isManagedCompute(compute: unknown): compute is ManagedCompute {
  return (
    typeof compute === "object" &&
    compute !== null &&
    "runtime" in compute &&
    "directory" in compute &&
    "entrypoint" in compute
  );
}

function collectStartableComputes(
  manifest: HostingManifest,
  outputDir: string,
): StartableCompute[] {
  const startable: StartableCompute[] = [];

  for (const [name, compute] of Object.entries(manifest.compute)) {
    if (!isManagedCompute(compute)) continue;

    const computeDir = path.join(outputDir, compute.directory);
    const entrypointPath = path.join(computeDir, compute.entrypoint);

    if (!fs.existsSync(entrypointPath)) {
      console.error(
        `Warning: compute entrypoint not found: ${entrypointPath} (${name})`,
      );
      continue;
    }

    startable.push({ name, computeDir, entrypoint: compute.entrypoint });
  }

  return startable;
}

function spawnCompute(target: StartableCompute, port: number): ChildProcess {
  // Strip test-runner env vars so compute entrypoints don't skip their
  // main() when spawned from within a test harness (e.g. VITEST, JEST_WORKER_ID).
  const { VITEST, VITEST_POOL_ID, JEST_WORKER_ID, ...cleanEnv } = process.env;

  // Not "node": a version manager may leave PATH holding a different Node, or none.
  const child = spawn(process.execPath, [target.entrypoint], {
    cwd: target.computeDir,
    env: {
      ...cleanEnv,
      AWS_LAMBDA_HTTP_ENDPOINT: `localhost:${port}`,
    },
    stdio: ["pipe", "inherit", "inherit"],
  });

  // Not defensive: Node rethrows an unhandled "error" event, killing the emulator.
  child.on("error", (err) => {
    console.error(
      `Compute server "${target.name}" failed to start: ${err.message}. Other computes keep serving; requests routed to "${target.name}" will fail.`,
    );
  });

  child.on("exit", (code) => {
    console.error(`Compute server "${target.name}" exited with code ${code}`);
  });

  return child;
}

export async function startComputeFleet(
  manifest: HostingManifest,
  outputDir: string,
): Promise<ComputeFleet> {
  const declaredNames = new Set(Object.keys(manifest.compute));
  const startable = collectStartableComputes(manifest, outputDir);
  const ports = await allocateDistinctPorts(startable.length);
  const running = new Map<string, ComputeProcess>();

  startable.forEach((target, index) => {
    const port = ports[index];
    console.log(
      `Starting compute server "${target.name}" from ${target.computeDir} on port ${port}`,
    );
    running.set(target.name, { process: spawnCompute(target, port), port });
  });

  return {
    lookup(computeName) {
      const compute = running.get(computeName);
      if (compute) {
        return { kind: "running", compute };
      }
      return declaredNames.has(computeName)
        ? { kind: "notStarted", computeName }
        : { kind: "unknown", computeName };
    },
    shutdown() {
      for (const compute of running.values()) {
        if (!compute.process.killed) {
          compute.process.kill("SIGTERM");
        }
      }
    },
  };
}
