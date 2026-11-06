/**
 * Starts the hosting emulator against a built `.amplify` directory and keeps it
 * running for a whole suite, so tests can send many requests to one instance.
 *
 * `TestPipelineRunner.runEmulator` starts and stops the emulator around a single
 * `GET /`; use this when a suite needs to check individual routes.
 */
import { spawn, type ChildProcess } from "child_process";
import * as http from "http";

export interface RunningEmulator {
  port: number;
  /** `http://127.0.0.1:<port>` */
  baseUrl: string;
  stop(): Promise<void>;
}

export interface StartEmulatorOptions {
  emulatorPath: string;
  outputDir: string;
  cwd: string;
  /** Extra environment variables for the emulator process. */
  env?: NodeJS.ProcessEnv;
  /** How long to wait for `GET /` to return a non-5xx status. */
  timeoutMs?: number;
  /** Prefix for emulator stderr lines in the test log. */
  logPrefix?: string;
}

export interface EmulatorResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export async function startEmulator(
  options: StartEmulatorOptions,
): Promise<RunningEmulator> {
  const port = await findFreePort();
  const prefix = options.logPrefix ?? "emulator";

  const proc = spawn(
    "node",
    [
      options.emulatorPath,
      "--output-dir",
      options.outputDir,
      "--port",
      String(port),
    ],
    {
      cwd: options.cwd,
      stdio: "pipe",
      env: { ...process.env, ...options.env },
    },
  );
  proc.stderr?.on("data", (data: Buffer) => {
    const msg = data.toString().trim();
    if (msg) console.error(`[${prefix}] ${msg}`);
  });

  const stop = async (): Promise<void> => {
    if (!proc.killed) {
      proc.kill("SIGTERM");
      await waitForProcessExit(proc, 3000);
    }
  };

  try {
    await waitForHealthy(port, options.timeoutMs ?? 30_000);
  } catch (error) {
    await stop();
    throw error;
  }

  return { port, baseUrl: `http://127.0.0.1:${port}`, stop };
}

/**
 * Sends one request and returns the status, headers and body. Redirects are
 * not followed, so a test can assert the 3xx status and `Location` itself.
 */
export function request(
  url: string,
  options: { method?: string; headers?: http.OutgoingHttpHeaders } = {},
): Promise<EmulatorResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: options.method ?? "GET", headers: options.headers },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body,
          }),
        );
      },
    );
    req.on("error", reject);
    req.setTimeout(10_000, () => {
      req.destroy();
      reject(new Error(`HTTP request timed out: ${url}`));
    });
    req.end();
  });
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number } | null;
      if (!addr) return reject(new Error("no address"));
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.once("error", reject);
  });
}

/**
 * Waits for a non-5xx `GET /`, so the compute behind the emulator is ready and
 * not just the emulator's own listener.
 */
function waitForHealthy(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() - start > timeoutMs) {
        reject(
          new Error(`Emulator did not become healthy within ${timeoutMs}ms`),
        );
        return;
      }
      const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        if (res.statusCode !== undefined && res.statusCode < 500) {
          resolve();
        } else {
          setTimeout(poll, 500);
        }
      });
      req.on("error", () => setTimeout(poll, 500));
      req.setTimeout(2000, () => {
        req.destroy();
        setTimeout(poll, 500);
      });
    };
    poll();
  });
}

/**
 * Uses a structural type for the exit subscription because the workspace
 * resolves more than one `@types/node`, which can drop ChildProcess's inherited
 * EventEmitter methods.
 */
function waitForProcessExit(
  proc: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  const emitter = proc as unknown as {
    once(event: "exit", listener: () => void): void;
  };
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    emitter.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
