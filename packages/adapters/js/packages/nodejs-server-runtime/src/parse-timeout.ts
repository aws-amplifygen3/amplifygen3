import { log } from "./log.js";

export function parseTimeout(
  envValue: string | undefined,
  defaultMs: number,
  prefix?: string,
): number {
  if (envValue === undefined || envValue === "") {
    return defaultMs;
  }

  const parsed = Number(envValue);
  if (!Number.isInteger(parsed) || parsed < 1) {
    log(
      "warn",
      `Invalid timeout value "${envValue}", using default ${defaultMs}ms`,
      prefix,
    );
    return defaultMs;
  }

  return parsed;
}
