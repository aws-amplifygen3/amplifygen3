import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * Removes Next's own trailing-slash redirects from the render compute when the
 * app sets `trailingSlash: true`.
 *
 * The platform already owns that redirect: the deployment manifest sends
 * `/about` to `/about/` at the edge, and the router forwards `/about/` to the
 * compute as `/about`. Left in place, Next answers that `/about` with a 308
 * back to `/about/`, and the browser loops. Next marks exactly these redirects
 * `internal` and omits them under `skipTrailingSlashRedirect`; removing them
 * here does the same for the server only, so the client bundle still writes
 * links as `/about/`. Customer redirects are kept.
 *
 * Used by both build paths: the native adapter (Next >= 16.2) and OpenNext
 * (older Next). `computeAppDir` is the directory holding the compute's `.next`.
 */
export async function stripTrailingSlashRedirectsFromCompute(
  computeAppDir: string,
): Promise<void> {
  const distDir = path.join(computeAppDir, ".next");
  const configPath = path.join(distDir, "required-server-files.json");
  const routesPath = path.join(distDir, "routes-manifest.json");
  if (!fs.existsSync(configPath) || !fs.existsSync(routesPath)) return;

  const { config } = JSON.parse(await fsp.readFile(configPath, "utf-8"));
  if (config?.trailingSlash !== true) return;

  const routes = JSON.parse(await fsp.readFile(routesPath, "utf-8"));
  const redirects = (routes.redirects ?? []).filter(
    (redirect: { internal?: boolean }) => redirect.internal !== true,
  );
  if (redirects.length === (routes.redirects ?? []).length) return;
  await fsp.writeFile(
    routesPath,
    JSON.stringify({ ...routes, redirects }, null, 2) + "\n",
  );
}
