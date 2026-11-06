import { existsSync } from "node:fs";
import path from "node:path";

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
 * A standalone server owns every path, so the artifact carries no static
 * origin at all. Serving an unmatched path proves that: with `staticAssets`
 * empty there is nothing for the emulator to fall back to, so a body from the
 * customer server can only have come through compute.
 */
describe("standalone-server fixture over the hosting emulator", () => {
  let workspace: ArtifactWorkspace | undefined;
  let session: EmulatorSession | undefined;
  let manifest: HostingManifest;

  beforeAll(async () => {
    workspace = createArtifactWorkspace("standalone");

    const result = await packageServer({
      projectRoot: fixtureProject("standalone-server"),
      outputDir: workspace.outputDir,
    });
    expect(result.classification).toBe("standalone-server");
    expect(result.computeNames).toEqual(["default"]);

    manifest = readManifest(workspace.outputDir);
    session = await startEmulatorSession({
      outputDir: workspace.outputDir,
      readyPath: "/health",
    });
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await session?.stop();
    if (workspace) removeArtifactWorkspace(workspace);
  }, SETUP_TIMEOUT_MS);

  it("records no static assets and creates no static directory", () => {
    expect(manifest.staticAssets).toBe("");
    expect(existsSync(path.join(workspace!.outputDir, "static"))).toBe(false);
  });

  it("leaves no artifact directory inside the checked-in fixture", () => {
    expect(
      existsSync(path.join(fixtureProject("standalone-server"), ".amplify")),
    ).toBe(false);
  });

  it("routes every path to the server compute", () => {
    expect(manifest.routes).toHaveLength(1);
    const [route] = manifest.routes;
    expect(route?.source).toBe("^/.*$");
    expect(route?.target).toEqual({ kind: "compute", computeName: "default" });
  });

  it("serves /health with 200", async () => {
    const response = await get(session!.port, "/health");

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ status: "ok" });
  });

  it("reaches the server for an unmatched path with no static origin", async () => {
    const response = await get(session!.port, "/no/such/page");

    expect(response.status).toBe(200);
    const body: unknown = JSON.parse(response.body);
    expect(body).toMatchObject({
      handledBy: "standalone-server",
      path: "/no/such/page",
    });
  });

  it("preserves the full request path including the query string", async () => {
    const response = await get(session!.port, "/echo?probe=1");

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ path: "/echo?probe=1" });
  });
});
