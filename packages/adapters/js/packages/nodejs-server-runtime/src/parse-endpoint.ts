export function parseEndpoint(envValue?: string): {
  host: string;
  port: number;
} {
  if (envValue === undefined || envValue === "") {
    return { host: "localhost", port: 3000 };
  }

  const lastColon = envValue.lastIndexOf(":");
  if (lastColon < 0) {
    throw new Error(
      `Invalid endpoint format: "${envValue}". Expected "host:port".`,
    );
  }

  const host = envValue.slice(0, lastColon);
  const portStr = envValue.slice(lastColon + 1);

  if (host.length === 0) {
    throw new Error(
      `Invalid endpoint format: "${envValue}". Host cannot be empty.`,
    );
  }

  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid endpoint format: "${envValue}". Port must be an integer between 1 and 65535.`,
    );
  }

  return { host, port };
}
