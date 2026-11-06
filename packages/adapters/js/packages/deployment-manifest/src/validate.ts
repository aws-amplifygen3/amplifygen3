// @ts-ignore -- JSON import with assertion for Node 22+ ESM compat
import deploymentSpecSchema from "./schema/deployment-specification.json" with { type: "json" };
import Ajv, { type ErrorObject } from "ajv";
import type { HostingManifest } from "./types.js";

const AjvConstructor = (Ajv as any).default ?? Ajv;
const ajv = new AjvConstructor({ allErrors: true, strict: false });
const validateSchema = ajv.compile(deploymentSpecSchema);

export function validateHostingManifest(manifest: unknown): HostingManifest {
  const valid = validateSchema(manifest);
  if (!valid) {
    const errors: ErrorObject[] = validateSchema.errors ?? [];
    const details = errors
      .map((e: ErrorObject) => `${e.instancePath || "/"}: ${e.message}`)
      .join("; ");
    throw new Error(`Generated hosting manifest is invalid: ${details}`);
  }

  const hostingManifest = manifest as HostingManifest;
  const computeNames = new Set(Object.keys(hostingManifest.compute));
  const errors: string[] = [];

  for (const route of hostingManifest.routes) {
    if (
      route.target?.kind === "compute" &&
      !computeNames.has(route.target.computeName)
    ) {
      errors.push(
        `route "${route.source}" target: computeName "${route.target.computeName}" does not exist in manifest.compute`,
      );
    }

    if (
      route.fallback?.kind === "compute" &&
      !computeNames.has(route.fallback.computeName)
    ) {
      errors.push(
        `route "${route.source}" fallback: computeName "${route.fallback.computeName}" does not exist in manifest.compute`,
      );
    }
  }

  const middleware = hostingManifest.middleware?.preCache;
  if (middleware && !computeNames.has(middleware.computeName)) {
    errors.push(
      `middleware: computeName "${middleware.computeName}" does not exist in manifest.compute`,
    );
  }

  if (errors.length > 0) {
    throw new Error(
      `Generated hosting manifest is invalid: ${errors.join("; ")}`,
    );
  }

  return hostingManifest;
}
