import { realpathSync } from "node:fs";
import path from "node:path";

import { WorkloadConfigurationError } from "./classify.js";

/**
 * Canonicalizes a path for containment comparison.
 *
 * Lexical resolution alone is unreliable: a symlinked prefix makes two
 * spellings of one directory compare as unrelated, and a home directory is
 * commonly reached through such a link.
 *
 * Output and static directories often do not exist yet, so realpath is applied
 * to the deepest ancestor that does exist and the missing tail is appended.
 */
export function resolveRealPath(candidate: string): string {
  const absolute = path.resolve(candidate);
  const missingSegments: string[] = [];
  let cursor = absolute;

  for (;;) {
    try {
      const resolvedAncestor = realpathSync(cursor);
      return path.join(resolvedAncestor, ...[...missingSegments].reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return absolute;
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function isSameOrInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

export interface OutputDestructionCheck {
  readonly projectRoot: string;
  readonly outputDir: string;
  readonly entrypoints: readonly string[];
  readonly staticAssetsDir?: string;
}

/**
 * Rejects an output directory whose recreation would destroy customer data.
 *
 * This guards `packageServer`'s `rmSync(outputDir, { recursive: true, force: true })`,
 * which is unconditional and where `force: true` suppresses the one error that
 * would otherwise stop it. The documented programmatic API computes `outputDir`
 * by string join, so a caller that joins a wrong or empty segment reaches this
 * deletion with a path covering their whole project.
 *
 * Deliberately narrower than the CLI's `assertOutputDirectorySafe`: it does not
 * require the output to sit inside the project. A programmatic caller
 * legitimately packages a read-only source tree into a directory elsewhere, and
 * only the CLI treats `deploy.output_directory` as project-relative policy.
 */
export function assertOutputNotDestructive(
  check: OutputDestructionCheck,
): void {
  const root = resolveRealPath(check.projectRoot);
  const outputPath = resolveRealPath(check.outputDir);

  if (outputPath === root) {
    throw new WorkloadConfigurationError(
      `Output directory "${check.outputDir}" resolves to the project root ${root}, which is deleted and recreated on every package: this would remove the entire project. ` +
        "Pass an outputDir that is a dedicated artifact directory, such as <projectRoot>/.amplify.",
    );
  }

  if (isSameOrInside(outputPath, root)) {
    throw new WorkloadConfigurationError(
      `Output directory "${check.outputDir}" resolves to ${outputPath}, which contains the project root ${root} and is deleted and recreated on every package: this would remove the project and everything beside it. ` +
        "Pass an outputDir that is a dedicated artifact directory, such as <projectRoot>/.amplify.",
    );
  }

  for (const entrypoint of check.entrypoints) {
    const entrypointPath = resolveRealPath(path.resolve(root, entrypoint));
    if (isSameOrInside(outputPath, entrypointPath)) {
      throw new WorkloadConfigurationError(
        `Output directory "${check.outputDir}" resolves to ${outputPath}, which contains server entrypoint "${entrypoint}" at ${entrypointPath}. ` +
          "The output directory is deleted before the server entry is read, so the entrypoint would be removed and then reported as missing. " +
          "Move the entrypoint out of the output directory, or pass a dedicated artifact directory as outputDir.",
      );
    }
  }

  if (
    check.staticAssetsDir === undefined ||
    check.staticAssetsDir.trim().length === 0
  ) {
    return;
  }

  const staticPath = resolveRealPath(path.resolve(root, check.staticAssetsDir));

  if (isSameOrInside(outputPath, staticPath)) {
    throw new WorkloadConfigurationError(
      `Static directory "${check.staticAssetsDir}" resolves to ${staticPath}, which is inside the output directory ${outputPath}. ` +
        "The output directory is deleted before static assets are copied, so the static source would be removed and the copy would fail with its source already gone. " +
        "Point staticAssetsDir outside the output directory.",
    );
  }

  // The staging directory is created as a SIBLING of outputDir, so an output
  // directory inside the static source puts staging inside it too and the copy
  // nests a duplicate subtree in the artifact.
  if (isSameOrInside(staticPath, outputPath)) {
    throw new WorkloadConfigurationError(
      `Static directory "${check.staticAssetsDir}" resolves to ${staticPath}, which contains the output directory ${outputPath}. ` +
        "The staging directory is created beside the output directory and would land inside the static source, copying itself into the artifact. " +
        "Point staticAssetsDir outside the output directory.",
    );
  }
}
