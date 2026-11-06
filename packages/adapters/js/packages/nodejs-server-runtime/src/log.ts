import type { LogLevel } from "./proxy-config.js";

export function log(
  level: LogLevel,
  message: string,
  prefix: string = "[server]",
): void {
  const line = `${prefix} ${message}\n`;
  if (level === "error") {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
}
