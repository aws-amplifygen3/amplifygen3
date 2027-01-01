import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { escapeRegex } from "./canonical-path.js";
import type { ManifestContribution } from "./emit.js";

const CONFIG_ENTRY = "@aws-amplifygen3/adapter-nodejs/config";
const ADAPTER_ENTRY = "@aws-amplifygen3/adapter-nodejs";

export interface DeclaredServer {
  name: string;
  /** Project-root-relative entrypoint, as declared. */
  entrypoint: string;
  routes: string[];
  /**
   * Project-relative files or directories packaged with the server beyond its
   * traced dependency closure: the declared contract for files the code
   * selects at runtime. A directory includes its whole subtree.
   */
  include?: string[];
}

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

/**
 * Reads the `servers` block the Amplify build command reads, through
 * adapter-nodejs's own reader so the two can never disagree. Returns null when
 * no server is declared, and throws when one is declared but unusable.
 */
export async function loadDeclaredServer(
  root: string,
  logger: Logger,
): Promise<DeclaredServer | null> {
  let readAmplifyConfig: (projectRoot: string) => {
    servers: ReadonlyMap<
      string,
      {
        entrypoint: string;
        routes?: readonly string[];
        staticDirectory?: string;
        include?: readonly string[];
      }
    >;
  };
  ({ readAmplifyConfig } = await import(CONFIG_ENTRY));

  const { servers } = readAmplifyConfig(root);
  if (servers.size === 0) return null;
  if (servers.size > 1) {
    throw new Error(
      `amplify.jsonc declares ${servers.size} servers, but a deployment runs one application server. Keep a single servers.<name> entry`,
    );
  }

  const [name, declared] = [...servers.entries()][0];
  if (!declared.routes || declared.routes.length === 0) {
    throw new Error(
      `servers.${name} declares no "routes". Without them the server would own every path and no static asset could ever serve. Declare the prefixes it answers, such as ["/api"]`,
    );
  }
  if (declared.staticDirectory) {
    logger.warn(
      `servers.${name}.static_directory is ignored: the Vite build supplies the static assets`,
    );
  }

  return {
    name,
    entrypoint: declared.entrypoint,
    routes: [...declared.routes],
    ...(declared.include === undefined
      ? {}
      : { include: [...declared.include] }),
  };
}

/**
 * The deployment's compute half: adapter-nodejs packages the declared server
 * into `amplifyDir` (the staging directory the emit publishes as
 * `.amplify/`) and returns its routes: prefix routes, which precede the
 * static plan, and for a page server the root route, which follows it.
 */
export async function contributeDeclaredServer(
  root: string,
  server: DeclaredServer,
  amplifyDir: string,
  runtimeConditions?: readonly string[],
  workingDirectory?: string,
  runtimeConditionGroups?: readonly (readonly string[])[],
  applicationDirectories?: readonly string[],
): Promise<ManifestContribution> {
  const { contributeServer } = (await import(ADAPTER_ENTRY)) as {
    contributeServer: (options: object) => Promise<ManifestContribution>;
  };
  return contributeServer({
    projectRoot: root,
    outputDir: amplifyDir,
    servers: {
      [server.name]: {
        entrypoint: server.entrypoint,
        routes: server.routes,
        ...(server.include === undefined ? {} : { include: server.include }),
      },
    },
    ...(runtimeConditions && runtimeConditions.length > 0
      ? { runtimeConditions }
      : {}),
    ...(runtimeConditionGroups && runtimeConditionGroups.length > 0
      ? { runtimeConditionGroups }
      : {}),
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(applicationDirectories && applicationDirectories.length > 0
      ? { applicationDirectories }
      : {}),
    hasStaticOrigin: true,
  });
}

/**
 * Dev proxy entries for the server's declared prefix routes, keyed as anchored
 * regexes so the prefix matching is the deployed route matching (`/api` and
 * `/api/...`, never `/apifoo`). Vite tests the key against the full request
 * URL, so the prefix may also end at a `?`. The deployed route matches the
 * path alone. Trailing slashes are dropped from declarations as the deployed
 * routes drop them. A root route (`"/"`) is not an entry: a page server takes
 * the requests Vite's own middlewares leave over, and the plugin wires it as
 * a middleware so Vite's module serving, publicDir and real files keep their
 * normal handling. The deployed route table makes the same split.
 */
export function proxyEntries(
  server: DeclaredServer,
  port: number,
): Record<string, string> {
  const entries: Record<string, string> = {};
  const target = `http://127.0.0.1:${port}`;
  for (const declared of server.routes) {
    const prefix = declared.replace(/\/+$/, "");
    if (prefix === "") continue;
    entries[`^${escapeRegex(prefix)}(?:[/?]|$)`] = target;
  }
  return entries;
}

export async function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

export interface RunningServer {
  stop(): Promise<void>;
  restart(): Promise<void>;
  alive(): boolean;
}

export interface RunOptions {
  /** Run under `node --watch`, restarting on changes to any imported file. */
  watch?: boolean;
  /** Spawn this file instead of the declared entrypoint (packaged compute). */
  entrypointOverride?: string;
  /** Working directory for the child. Defaults to the project root. */
  cwd?: string;
  /** Extra environment for the child (a packaged launcher's contract). */
  env?: Record<string, string>;
  /** Environment variables to withhold from the child. */
  omitEnv?: string[];
}

const EXIT_GRACE_MS = 5_000;

/**
 * Runs the declared server as a child process on `port`, the way the hosted
 * runtime does: the entrypoint listens on `PORT`. Resolves once the port
 * answers, so the first proxied request finds a listener. It also resolves,
 * with a warning, after 15 s without an answer or at once when the
 * entrypoint does not exist yet. Stops and restarts are serialized, and a
 * restart waits for the old process to exit, because it holds the port the
 * replacement must bind.
 */
export async function runDeclaredServer(
  root: string,
  server: DeclaredServer,
  port: number,
  logger: Logger,
  options: RunOptions = {},
): Promise<RunningServer> {
  const entrypoint =
    options.entrypointOverride ?? path.resolve(root, server.entrypoint);
  const cwd = options.cwd ?? root;
  if (/\.[mc]?tsx?$/.test(entrypoint)) {
    logger.warn(
      `servers.${server.name}: ${server.entrypoint} runs here through Node's type stripping, but the deploy build packages compiled JavaScript only. Point the entrypoint at your compiled output and run its build watcher alongside`,
    );
  }

  let child: ChildProcess | null = null;
  let childExited: Promise<void> = Promise.resolve();
  let stopped = false;
  let restartQueued = false;
  // Every stop and restart chains here, so a slow shutdown and a fast edit
  // can never race two children onto the port.
  let lifecycle: Promise<void> = Promise.resolve();

  const start = () => {
    const nodeArgs = options.watch
      ? ["--watch", "--watch-preserve-output", entrypoint]
      : [entrypoint];
    const env: Record<string, string | undefined> = {
      ...process.env,
      PORT: String(port),
      ...options.env,
    };
    for (const name of options.omitEnv ?? []) delete env[name];
    const proc = spawn(process.execPath, nodeArgs, {
      cwd,
      env,
      stdio: "inherit",
    });
    child = proc;
    childExited = new Promise((resolve) => proc.once("exit", () => resolve()));
    proc.once("exit", (code) => {
      if (!stopped && code !== null && code !== 0) {
        logger.warn(
          `servers.${server.name} exited with code ${code}. It restarts on the next change to ${server.entrypoint}`,
        );
      }
    });
  };

  const stopChild = async () => {
    const proc = child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = childExited;
    proc.kill("SIGTERM");
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) =>
        setTimeout(() => resolve(false), EXIT_GRACE_MS).unref(),
      ),
    ]);
    if (!graceful) {
      proc.kill("SIGKILL");
      await exited;
    }
  };

  // The entrypoint may not exist yet (a compiler writes it alongside dev).
  // The caller's watcher restarts us when it appears.
  const startIfPresent = async () => {
    if (!fs.existsSync(entrypoint)) {
      logger.warn(
        `servers.${server.name}: entrypoint ${server.entrypoint} does not exist yet. The server answers ${server.routes.join(", ")} once the entrypoint is written`,
      );
      return;
    }
    start();
    const ready = await waitForPort(port, 15_000);
    if (ready) {
      logger.info(
        `servers.${server.name} listening on 127.0.0.1:${port} for ${server.routes.join(", ")}`,
      );
    } else {
      logger.warn(
        `servers.${server.name} did not answer on port ${port} within 15s. Requests to ${server.routes.join(", ")} may fail until it does`,
      );
    }
  };

  await startIfPresent();

  return {
    stop() {
      stopped = true;
      lifecycle = lifecycle.then(stopChild);
      return lifecycle;
    },
    restart() {
      if (restartQueued) return lifecycle;
      restartQueued = true;
      lifecycle = lifecycle.then(async () => {
        restartQueued = false;
        await stopChild();
        if (stopped) return;
        await startIfPresent();
      });
      return lifecycle;
    },
    alive() {
      return (
        child !== null && child.exitCode === null && child.signalCode === null
      );
    },
  };
}

async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ port, host: "127.0.0.1" });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (connected) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

/**
 * The deployment anchor: `amplify.jsonc` and the CLI's `output_directory` live
 * at the project root, which is not always Vite's `root` (`root: "client"`).
 * The nearest directory at or above Vite's root holding an Amplify config is
 * the project root. An Amplify config always outranks a nested
 * `package.json`, so a frontend with its own package cannot hide the parent's
 * declared servers. Without one, the nearest `package.json` wins. The search
 * never climbs past a repository root (`.git`).
 */
export function findProjectRoot(viteRoot: string): string {
  let dir = viteRoot;
  let nearestPackage: string | null = null;
  for (;;) {
    if (
      fs.existsSync(path.join(dir, "amplify.jsonc")) ||
      fs.existsSync(path.join(dir, "amplify.json"))
    ) {
      return dir;
    }
    if (
      nearestPackage === null &&
      fs.existsSync(path.join(dir, "package.json"))
    ) {
      nearestPackage = dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir || fs.existsSync(path.join(dir, ".git"))) {
      return nearestPackage ?? viteRoot;
    }
    dir = parent;
  }
}
