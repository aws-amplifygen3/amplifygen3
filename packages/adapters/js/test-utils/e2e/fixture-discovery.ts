import * as fs from "fs";
import * as path from "path";
import { FrameworkConfig } from "./types";

function hasDependency(packageJsonPath: string, dep: string): boolean {
  try {
    const content = fs.readFileSync(packageJsonPath, "utf-8");
    const pkg = JSON.parse(content);
    return (
      dep in (pkg.dependencies ?? {}) || dep in (pkg.devDependencies ?? {})
    );
  } catch {
    return false;
  }
}

function hasConfigFile(dirPath: string, configFiles: string[]): boolean {
  return configFiles.some((f) => fs.existsSync(path.join(dirPath, f)));
}

/**
 * Discovers valid fixture app directories from a base path using framework-specific markers.
 */
export function discoverFixtures(
  basePath: string,
  framework: FrameworkConfig,
): string[] {
  if (!fs.existsSync(basePath) || !fs.statSync(basePath).isDirectory()) {
    return [];
  }

  const entries = fs.readdirSync(basePath, { withFileTypes: true });
  const fixtures: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const dirPath = path.resolve(basePath, entry.name);
    const packageJsonPath = path.join(dirPath, "package.json");
    const hasPackageJson = fs.existsSync(packageJsonPath);
    const hasDep =
      hasPackageJson &&
      hasDependency(packageJsonPath, framework.fixtureMarkers.packageDep);
    const hasConfig = hasConfigFile(
      dirPath,
      framework.fixtureMarkers.configFiles,
    );

    if (hasDep && hasConfig) {
      fixtures.push(dirPath);
    } else {
      const reasons: string[] = [];
      if (!hasPackageJson) reasons.push("missing package.json");
      else if (!hasDep)
        reasons.push(
          `package.json does not contain "${framework.fixtureMarkers.packageDep}" dependency`,
        );
      if (!hasConfig)
        reasons.push(
          `missing config file (${framework.fixtureMarkers.configFiles.join(", ")})`,
        );
      console.warn(`Skipping directory "${entry.name}": ${reasons.join("; ")}`);
    }
  }

  return fixtures;
}
