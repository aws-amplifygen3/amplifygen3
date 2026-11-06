import fs from "node:fs";
import { vi } from "vitest";
import type {
  RoutesManifest,
  MiddlewareManifest,
} from "../../../src/opennext/createAmplifyBundle";

/**
 * Sets up fs mocks for required-server-files.json, app-path-routes-manifest.json,
 * routes-manifest.json, and middleware-manifest.json. Shared across multiple test files.
 */
export function setupManifestMocks(opts: {
  config?: Record<string, unknown>;
  appPathRoutes?: Record<string, string>;
  routesManifest?: RoutesManifest;
  middlewareManifest?: MiddlewareManifest;
  prerenderManifest?: Record<string, unknown>;
}) {
  vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
    const filePath = String(p);
    if (filePath.includes("required-server-files.json")) return !!opts.config;
    if (filePath.includes("app-path-routes-manifest.json"))
      return !!opts.appPathRoutes;
    if (filePath.includes("routes-manifest.json")) return !!opts.routesManifest;
    if (filePath.includes("middleware-manifest.json"))
      return !!opts.middlewareManifest;
    if (filePath.includes("prerender-manifest.json"))
      return !!opts.prerenderManifest;
    return false;
  });
  vi.mocked(fs.readFileSync).mockImplementation((p: any, _encoding?: any) => {
    const filePath = String(p);
    if (filePath.includes("required-server-files.json"))
      return JSON.stringify({ config: opts.config ?? {} });
    if (filePath.includes("app-path-routes-manifest.json"))
      return JSON.stringify(opts.appPathRoutes ?? {});
    if (filePath.includes("routes-manifest.json"))
      return JSON.stringify(opts.routesManifest ?? {});
    if (filePath.includes("middleware-manifest.json"))
      return JSON.stringify(opts.middlewareManifest ?? {});
    if (filePath.includes("prerender-manifest.json")) {
      if (!opts.prerenderManifest) throw new Error("ENOENT");
      return JSON.stringify(opts.prerenderManifest);
    }
    return "";
  });
}
