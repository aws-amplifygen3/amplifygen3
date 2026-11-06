import { statSync } from "node:fs";
import { copyFile, mkdir, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

export class StaticAssetsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaticAssetsError";
  }
}

export interface ResolvedStaticAssets {
  /** Absolute source directory inside the project. */
  readonly absolute: string;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

export async function realpathOrResolve(candidate: string): Promise<string> {
  try {
    return await realpath(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

async function readLiteralTarget(source: string): Promise<string | undefined> {
  try {
    return path.resolve(path.dirname(source), await readlink(source));
  } catch {
    return undefined;
  }
}

function linkIntoOutputMessage(
  source: string,
  target: string,
  realOutputDir: string,
): string {
  return (
    `Static assets copy failed: symlink "${source}" resolves to "${target}", inside the output directory "${realOutputDir}". ` +
    "The output directory is deleted and recreated on every build, so this link would dangle on the next rebuild. " +
    "Replace it with a copy of the file, or point it outside the output directory."
  );
}

/**
 * Resolves the declared static output directory against the project root.
 *
 * The directory must exist before it is recorded in the manifest: the platform
 * validator rejects a manifest whose `staticAssets` names a directory absent
 * from the deployment files, and that failure only surfaces after upload.
 */
/**
 * Split from the existence check so the CLI can reject an impossible value BEFORE
 * running the customer's build. Existence must stay behind: `dist/` is commonly
 * created by that build.
 */
export function assertStaticAssetsShape(
  projectRoot: string,
  staticAssetsDir: string,
): void {
  if (staticAssetsDir.trim().length === 0) {
    throw new StaticAssetsError(
      'Static assets directory must be a relative directory name; "" is the platform\'s no-static-assets sentinel and cannot back a static route.',
    );
  }

  if (
    path.isAbsolute(staticAssetsDir) ||
    /^[A-Za-z]:[/\\]/.test(staticAssetsDir)
  ) {
    throw new StaticAssetsError(
      `Static assets directory "${staticAssetsDir}" must be relative to the project root, not absolute.`,
    );
  }

  const absolute = path.resolve(projectRoot, staticAssetsDir);
  if (!isInside(projectRoot, absolute) || absolute === projectRoot) {
    throw new StaticAssetsError(
      `Static assets directory "${staticAssetsDir}" resolves outside the project root "${projectRoot}". Point it at a directory inside the project.`,
    );
  }
}

export function resolveStaticAssets(
  projectRoot: string,
  staticAssetsDir: string,
): ResolvedStaticAssets {
  assertStaticAssetsShape(projectRoot, staticAssetsDir);

  const absolute = path.resolve(projectRoot, staticAssetsDir);

  let isDirectory: boolean;
  try {
    isDirectory = statSync(absolute).isDirectory();
  } catch {
    throw new StaticAssetsError(
      `Static assets directory "${staticAssetsDir}" was not found at ${absolute}. Build the project so the static output exists, or correct the configured static directory.`,
    );
  }

  if (!isDirectory) {
    throw new StaticAssetsError(
      `Static assets directory "${staticAssetsDir}" at ${absolute} is not a directory.`,
    );
  }

  return { absolute };
}

/**
 * Reproduces one symlink found inside the static output, or rejects it.
 *
 * A link is never preserved as a link. Deployment packaging models a ZIP entry
 * as either a file or an empty directory, so a link that survives packaging
 * arrives as a regular file holding its target's text. Flattening a file link
 * is bounded and produces the bytes the runtime would have served. A directory
 * link is rejected instead of expanded: an ancestor link expands without bound,
 * and build output has no convention that depends on one.
 */
/**
 * Must stay shared with {@link assertStaticAssetsPackageable}: a second definition
 * lets the pre-flight accept a link the copy rejects, after the previous artifact is
 * already deleted.
 */
async function classifyStaticLink(
  source: string,
  realProjectRoot: string,
  realOutputDir: string,
): Promise<string> {
  let realTarget: string;
  try {
    realTarget = await realpath(source);
  } catch {
    const literalTarget = await readLiteralTarget(source);
    if (literalTarget !== undefined && isInside(realOutputDir, literalTarget)) {
      throw new StaticAssetsError(
        linkIntoOutputMessage(source, literalTarget, realOutputDir),
      );
    }
    throw new StaticAssetsError(
      `Static assets copy failed: symlink "${source}" cannot be resolved. Remove the broken link or point it at a file inside the project.`,
    );
  }

  if (isInside(realOutputDir, realTarget)) {
    throw new StaticAssetsError(
      linkIntoOutputMessage(source, realTarget, realOutputDir),
    );
  }

  if (!isInside(realProjectRoot, realTarget)) {
    throw new StaticAssetsError(
      `Static assets copy failed: symlink "${source}" resolves to "${realTarget}", outside the project root "${realProjectRoot}". Only files inside the project can be deployed; replace the link with a copy of the target.`,
    );
  }

  if (statSync(realTarget).isDirectory()) {
    throw new StaticAssetsError(
      `Static assets copy failed: "${source}" is a symlink to directory "${realTarget}". Replace it with a real directory so the deployed artifact does not depend on link support.`,
    );
  }

  return realTarget;
}

async function copyStaticLink(
  source: string,
  destination: string,
  realProjectRoot: string,
  realOutputDir: string,
): Promise<void> {
  await copyFile(
    await classifyStaticLink(source, realProjectRoot, realOutputDir),
    destination,
  );
}

/**
 * A missing or non-directory root returns silently rather than throwing:
 * `resolveStaticAssets` already reports those from `planPackage`, which runs before
 * the previous artifact is removed.
 */
export async function assertStaticAssetsPackageable(
  projectRoot: string,
  staticAssetsDir: string,
  outputDir: string,
): Promise<void> {
  const absolute = path.resolve(projectRoot, staticAssetsDir);
  if (!isExistingDirectory(absolute)) {
    return;
  }

  await walkStaticEntries(
    absolute,
    await realpath(projectRoot),
    await realpathOrResolve(outputDir),
  );
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

async function walkStaticEntries(
  sourceDir: string,
  realProjectRoot: string,
  realOutputDir: string,
): Promise<void> {
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);

    if (entry.isSymbolicLink()) {
      await classifyStaticLink(source, realProjectRoot, realOutputDir);
    } else if (entry.isDirectory()) {
      await walkStaticEntries(source, realProjectRoot, realOutputDir);
    } else if (!entry.isFile()) {
      throw new StaticAssetsError(
        `Static assets copy failed: "${source}" is neither a file, directory, nor symlink and cannot be deployed.`,
      );
    }
  }
}

/**
 * Copies the static output into the artifact so the directory named by
 * `manifest.staticAssets` exists in the deployed files rather than only at the
 * project source path.
 *
 * `readdir({ withFileTypes: true })` reports link entries without following
 * them, so a symlink is handled as a link instead of being walked as the
 * directory it points at.
 */
export async function copyStaticAssets(
  sourceDir: string,
  destinationDir: string,
  realProjectRoot: string,
  realOutputDir: string,
): Promise<void> {
  await mkdir(destinationDir, { recursive: true });

  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);
    const destination = path.join(destinationDir, entry.name);

    if (entry.isSymbolicLink()) {
      await copyStaticLink(source, destination, realProjectRoot, realOutputDir);
    } else if (entry.isDirectory()) {
      await copyStaticAssets(
        source,
        destination,
        realProjectRoot,
        realOutputDir,
      );
    } else if (entry.isFile()) {
      await copyFile(source, destination);
    } else {
      throw new StaticAssetsError(
        `Static assets copy failed: "${source}" is neither a file, directory, nor symlink and cannot be deployed.`,
      );
    }
  }
}
