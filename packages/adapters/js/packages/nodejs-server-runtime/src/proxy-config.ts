export interface ProxyConfig {
  /** Relative path to the framework's server entry file (e.g., "./server.js") */
  serverEntry: string;

  /** Module system used by the server entry: "cjs" or "esm" */
  moduleSystem: "cjs" | "esm";

  /** Maps generic host/port concepts to framework-specific env var names */
  envMapping: {
    host: string;
    port: string;
  };

  /** Optional additional environment variables to set before loading the server */
  extraEnv?: Record<string, string>;

  /** Health check configuration */
  healthCheck?: {
    path?: string; // Defaults to "/"
    timeoutMs?: number; // Defaults to 30000
  };

  /**
   * Grace period in ms before process.exit(0) after SIGTERM. Defaults to
   * 500. Must stay below the hosting runtime's SIGTERM→SIGKILL shutdown
   * window or the process is force-killed before it can exit cleanly.
   */
  gracePeriodMs?: number;

  /** Log prefix string. Defaults to "[server]" */
  logPrefix?: string;
}

export type LogLevel = "info" | "warn" | "error";
