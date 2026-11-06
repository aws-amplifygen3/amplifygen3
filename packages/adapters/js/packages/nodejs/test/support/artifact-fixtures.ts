import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";

const supportDir = path.dirname(fileURLToPath(import.meta.url));

const FIXTURES_DIR = path.join(supportDir, "..", "fixtures");
const MANIFEST_FILENAME = "deployment-manifest.json";

export interface ArtifactWorkspace {
  readonly root: string;
  readonly outputDir: string;
}

export function fixtureProject(name: string): string {
  return path.join(FIXTURES_DIR, name);
}

/**
 * A private artifact root outside the repository.
 *
 * Packaging writes into a temporary directory rather than next to the fixture
 * so a checked-in fixture never gains build output, and so two suites running
 * concurrently cannot share an artifact path.
 */
export function createArtifactWorkspace(label: string): ArtifactWorkspace {
  const root = mkdtempSync(path.join(tmpdir(), `amplify-nodejs-e2e-${label}-`));
  return { root, outputDir: path.join(root, ".amplify") };
}

export function removeArtifactWorkspace(workspace: ArtifactWorkspace): void {
  rmSync(workspace.root, { recursive: true, force: true });
}

export function readManifest(outputDir: string): HostingManifest {
  const raw = readFileSync(path.join(outputDir, MANIFEST_FILENAME), "utf8");
  return JSON.parse(raw) as HostingManifest;
}
