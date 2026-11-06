/**
 * Framework-agnostic test pipeline runner.
 * Orchestrates: discover → build → transform → emulate → cleanup
 */

import { execSync, spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";

import { discoverFixtures } from "./fixture-discovery";
import { StepTimer } from "./step-timer";
import { TempDirManager } from "./temp-dir-manager";
import { PipelineConfig, StepResult } from "./types";

const DEFAULT_EMULATOR_PORT = 8085;

export class TestPipelineRunner {
  private config: PipelineConfig;
  private tempDirManager: TempDirManager;

  constructor(config: PipelineConfig) {
    this.config = config;
    this.tempDirManager = new TempDirManager();
  }

  discoverFixtures(): string[] {
    return discoverFixtures(
      this.config.fixtureBasePath,
      this.config.frameworkConfig,
    );
  }

  async runBuild(fixturePath: string, timeoutMs?: number): Promise<StepResult> {
    const timer = new StepTimer();
    timer.start("build");

    try {
      const timeout = timeoutMs ?? this.config.buildTimeoutMs;
      const { buildCommand, buildOutputDir } = this.config.frameworkConfig;

      execSync(buildCommand, { cwd: fixturePath, timeout, stdio: "pipe" });

      const outputPath = path.join(fixturePath, buildOutputDir);
      if (!fs.existsSync(outputPath)) {
        const result = timer.stop("build");
        result.passed = false;
        result.error = `${buildOutputDir}/ directory does not exist after build`;
        return result;
      }

      return timer.stop("build");
    } catch (error: unknown) {
      const result = timer.stop("build");
      result.passed = false;
      result.error = isTimeoutError(error)
        ? `Build timed out after ${timeoutMs ?? this.config.buildTimeoutMs}ms`
        : getExecError(error);
      if (isTimeoutError(error)) result.details = { timeout: true };
      return result;
    }
  }

  async runTransform(
    fixturePath: string,
    outputDir: string,
  ): Promise<StepResult> {
    const timer = new StepTimer();
    timer.start("transform");

    try {
      await this.config.frameworkConfig.transform(fixturePath, outputDir);
      return timer.stop("transform");
    } catch (error: unknown) {
      const result = timer.stop("transform");
      result.passed = false;
      result.error = error instanceof Error ? error.message : String(error);
      return result;
    }
  }

  /**
   * Starts the hosting emulator on the fixture's .amplify output, verifies the app
   * is servable by hitting the root URL, then shuts it down.
   */
  async runEmulator(
    fixturePath: string,
    timeoutMs?: number,
  ): Promise<StepResult> {
    const timer = new StepTimer();
    timer.start("emulate");

    const timeout = timeoutMs ?? this.config.emulatorTimeoutMs;
    const port = this.config.emulatorPort ?? DEFAULT_EMULATOR_PORT;
    let emulatorProcess: ChildProcess | undefined;

    try {
      const outputDir = path.join(fixturePath, ".amplify");
      const emulatorScript = this.config.emulatorPath;

      if (!fs.existsSync(emulatorScript)) {
        console.error(
          `[runEmulator] FAIL: emulator script not found at ${emulatorScript}`,
        );
        const result = timer.stop("emulate");
        result.passed = false;
        result.error = `Emulator script not found: ${emulatorScript}`;
        return result;
      }

      const manifestPath = path.join(outputDir, "deployment-manifest.json");
      if (!fs.existsSync(manifestPath)) {
        console.error(
          `[runEmulator] FAIL: deployment-manifest.json not found at ${manifestPath}`,
        );
        const result = timer.stop("emulate");
        result.passed = false;
        result.error = "deployment-manifest.json not found in .amplify";
        return result;
      }

      emulatorProcess = spawn(
        "node",
        [emulatorScript, "--output-dir", outputDir],
        {
          cwd: fixturePath,
          stdio: "pipe",
        },
      );

      emulatorProcess.stdout?.on("data", (data: Buffer) => {
        console.log(`[runEmulator] stdout: ${data.toString().trim()}`);
      });
      emulatorProcess.stderr?.on("data", (data: Buffer) => {
        console.error(`[runEmulator] stderr: ${data.toString().trim()}`);
      });
      emulatorProcess.on("exit", (code) => {
        console.log(`[runEmulator] emulator process exited with code ${code}`);
      });

      await waitForHealthy(port, Math.min(timeout, 30_000));

      const response = await httpGet(`http://localhost:${port}/`);

      if (response.statusCode === undefined || response.statusCode >= 500) {
        console.error(
          `[runEmulator] FAIL: status ${response.statusCode}, body: ${response.body.slice(0, 500)}`,
        );
        const result = timer.stop("emulate");
        result.passed = false;
        result.error = `Emulator returned status ${response.statusCode} for /`;
        return result;
      }

      const result = timer.stop("emulate");
      result.details = { port, statusCode: response.statusCode };
      return result;
    } catch (error: unknown) {
      console.error(
        `[runEmulator] CATCH: ${error instanceof Error ? error.message : String(error)}`,
      );
      const result = timer.stop("emulate");
      result.passed = false;
      result.error = error instanceof Error ? error.message : String(error);
      return result;
    } finally {
      if (emulatorProcess && !emulatorProcess.killed) {
        emulatorProcess.kill("SIGTERM");
        // Wait for the process to actually exit
        await new Promise<void>((resolve) => {
          emulatorProcess!.on("exit", () => resolve());
          setTimeout(resolve, 3000);
        });
        await waitForPortFree(port, 5000);
      }
    }
  }

  async cleanup(fixturePath: string, tempDir: string): Promise<StepResult> {
    const timer = new StepTimer();
    timer.start("cleanup");

    try {
      if (tempDir) await this.tempDirManager.cleanup(tempDir);

      for (const dir of this.config.frameworkConfig.cleanupDirs) {
        await fs.promises.rm(path.join(fixturePath, dir), {
          recursive: true,
          force: true,
        });
      }

      return timer.stop("cleanup");
    } catch (error: unknown) {
      const result = timer.stop("cleanup");
      result.passed = false;
      result.error = error instanceof Error ? error.message : String(error);
      console.warn(`Cleanup failed for ${fixturePath}:`, error);
      return result;
    }
  }
}

function isTimeoutError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const err = error as Record<string, unknown>;
    return err.killed === true || err.signal === "SIGTERM";
  }
  return false;
}

function getExecError(error: unknown): string {
  if (error && typeof error === "object") {
    const err = error as Record<string, unknown>;
    const stderr = err.stderr
      ? Buffer.isBuffer(err.stderr)
        ? err.stderr.toString()
        : String(err.stderr)
      : "";
    const stdout = err.stdout
      ? Buffer.isBuffer(err.stdout)
        ? err.stdout.toString()
        : String(err.stdout)
      : "";
    const message = error instanceof Error ? error.message : String(error);
    const parts = [message];
    if (stderr) parts.push(`stderr: ${stderr}`);
    if (stdout) parts.push(`stdout: ${stdout}`);
    return parts.join("\n");
  }
  return String(error);
}

function waitForServer(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Server did not start within ${timeoutMs}ms`));
        return;
      }
      const req = http.get(`http://localhost:${port}/`, (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => setTimeout(poll, 500));
      req.setTimeout(1000, () => {
        req.destroy();
        setTimeout(poll, 500);
      });
    };
    poll();
  });
}

/**
 * Waits for the server to return a non-5xx response, indicating the full
 * stack (emulator + compute) is ready to serve requests.
 */
function waitForHealthy(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() - start > timeoutMs) {
        reject(
          new Error(`Server did not become healthy within ${timeoutMs}ms`),
        );
        return;
      }
      const req = http.get(`http://localhost:${port}/`, (res) => {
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

function waitForPortFree(port: number, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() - start > timeoutMs) {
        // Port didn't free in time, but don't block the pipeline
        console.error(
          `[waitForPortFree] port ${port} still in use after ${timeoutMs}ms, continuing`,
        );
        resolve();
        return;
      }
      const server = http.createServer();
      server.once("error", () => {
        // Port still in use, try again
        setTimeout(poll, 300);
      });
      server.once("listening", () => {
        server.close(() => resolve());
      });
      server.listen(port);
    };
    poll();
  });
}

function httpGet(url: string): Promise<{ statusCode?: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on("end", () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on("error", reject);
    req.setTimeout(10_000, () => {
      req.destroy();
      reject(new Error("HTTP request timed out"));
    });
  });
}
