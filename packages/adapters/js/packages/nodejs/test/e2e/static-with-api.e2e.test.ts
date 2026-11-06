import path from "node:path";
import { existsSync } from "node:fs";

import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { packageServer } from "../../src/index.js";
import {
  createArtifactWorkspace,
  fixtureProject,
  readManifest,
  removeArtifactWorkspace,
  type ArtifactWorkspace,
} from "../support/artifact-fixtures.js";
import {
  startEmulatorSession,
  type EmulatorSession,
} from "../support/emulator-session.js";
import { get } from "../support/lifecycle-wire.js";

const SETUP_TIMEOUT_MS = 120_000;

/**
 * Static output fronted by one API server. The server declaration is passed as
 * an in-memory option, exactly as a consuming adapter supplies it, so no
 * configuration file participates.
 *
 * `hasServerCompute: false` is what makes this classification reachable: a
 * caller whose own build already produces a server compute is rejected instead.
 */
describe("static-with-api fixture over the hosting emulator", () => {
  let workspace: ArtifactWorkspace | undefined;
  let session: EmulatorSession | undefined;
  let manifest: HostingManifest;

  beforeAll(async () => {
    workspace = createArtifactWorkspace("static-api");

    const result = await packageServer({
      projectRoot: fixtureProject("static-with-api"),
      outputDir: workspace.outputDir,
      framework: { name: "Astro", hasServerCompute: false },
      servers: { api: { entrypoint: "api/server.js", routes: ["/api"] } },
      staticAssetsDir: "public",
    });
    expect(result.classification).toBe("static-with-api");
    expect(result.computeNames).toEqual(["api"]);

    manifest = readManifest(workspace.outputDir);
    session = await startEmulatorSession({
      outputDir: workspace.outputDir,
      readyPath: "/api/ready",
    });
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await session?.stop();
    if (workspace) removeArtifactWorkspace(workspace);
  }, SETUP_TIMEOUT_MS);

  it("copies the static output into the artifact's static directory", () => {
    expect(manifest.staticAssets).toBe("static");
    expect(
      existsSync(path.join(workspace!.outputDir, "static", "index.html")),
    ).toBe(true);
    expect(existsSync(path.join(workspace!.outputDir, "public"))).toBe(false);
  });

  it("places the API compute route ahead of the static catch-all", () => {
    const computeIndex = manifest.routes.findIndex(
      (route) => route.target?.kind === "compute",
    );
    const staticIndex = manifest.routes.findIndex(
      (route) => route.target?.kind === "static",
    );

    expect(computeIndex).toBe(0);
    expect(staticIndex).toBeGreaterThan(computeIndex);
    expect(manifest.routes[staticIndex]?.source).toBe("^/.*$");
  });

  it("serves / from static assets", async () => {
    const response = await get(session!.port, "/");

    expect(response.status).toBe(200);
    expect(response.body).toContain("STATIC_INDEX_MARKER");
    expect(response.headers["content-type"]).toContain("text/html");
  });

  it("serves a non-API path from static assets", async () => {
    const response = await get(session!.port, "/about.html");

    expect(response.status).toBe(200);
    expect(response.body).toContain("STATIC_ABOUT_MARKER");
  });

  it("reaches compute for /api/echo with the prefix preserved", async () => {
    const response = await get(session!.port, "/api/echo");

    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as {
      path: string;
      handledBy: string;
    };
    expect(body.handledBy).toBe("static-with-api-server");
    expect(body.path).toBe("/api/echo");
  });

  it("does not strip the prefix from a nested API path", async () => {
    const response = await get(session!.port, "/api/nested/deep?probe=1");

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      path: "/api/nested/deep?probe=1",
    });
  });
});
