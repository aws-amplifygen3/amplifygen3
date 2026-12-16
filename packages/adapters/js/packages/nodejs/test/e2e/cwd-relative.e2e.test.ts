import { realpathSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { packageServer } from "../../src/index.js";
import {
  createArtifactWorkspace,
  fixtureProject,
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
 * The emulator starts compute with the compute root as cwd, as the platform
 * does, while the application sits in its nested `app/` directory. The fixture
 * reads `public/`, `views/` and a data file relative to cwd, so `/cwd` reports
 * the compute root and the three file routes return 500 ENOENT unless the
 * launcher runs the server from the app root.
 */
describe("cwd-relative fixture over the hosting emulator", () => {
  let workspace: ArtifactWorkspace | undefined;
  let session: EmulatorSession | undefined;

  beforeAll(async () => {
    workspace = createArtifactWorkspace("cwd-relative");

    const result = await packageServer({
      projectRoot: fixtureProject("cwd-relative"),
      outputDir: workspace.outputDir,
    });
    expect(result.classification).toBe("standalone-server");

    session = await startEmulatorSession({
      outputDir: workspace.outputDir,
      readyPath: "/health",
    });
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await session?.stop();
    if (workspace) removeArtifactWorkspace(workspace);
  }, SETUP_TIMEOUT_MS);

  it("runs the server from the app root, not the compute root", async () => {
    const response = await get(session!.port, "/cwd");

    expect(response.status).toBe(200);
    expect(response.body).toBe(
      realpathSync(
        path.join(workspace!.outputDir, "compute", "default", "app"),
      ),
    );
  });

  it("serves a file from a cwd-relative public directory", async () => {
    const response = await get(session!.port, "/hello.txt");

    expect(response.status).toBe(200);
    expect(response.body).toBe("hello from public\n");
  });

  it("reads a template from a cwd-relative views directory", async () => {
    const response = await get(session!.port, "/view");

    expect(response.status).toBe(200);
    expect(response.body).toBe("<p>rendered from views</p>\n");
  });

  it("reads a data file relative to the project root", async () => {
    const response = await get(session!.port, "/data");

    expect(response.status).toBe(200);
    expect(response.body).toBe("data from project root\n");
  });
});
