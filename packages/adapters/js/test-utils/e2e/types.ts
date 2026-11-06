/**
 * Shared types for the framework-agnostic E2E test pipeline.
 */

/**
 * Framework-specific configuration that each adapter must provide.
 * This is the main extension point for adding new framework support.
 */
export interface FrameworkConfig {
  /** Human-readable framework name (e.g., 'Next.js', 'Nuxt', 'Astro') */
  name: string;

  /** Shell command to build the framework app (e.g., 'npx next build') */
  buildCommand: string;

  /** Directory name produced by the build (e.g., '.next', '.nuxt', 'dist') */
  buildOutputDir: string;

  /** Directories to clean up after tests (e.g., ['.next', '.amplify']) */
  cleanupDirs: string[];

  /**
   * Fixture discovery markers.
   * A valid fixture must have a package.json with `packageDep` in deps/devDeps
   * AND at least one of the `configFiles` present.
   */
  fixtureMarkers: {
    packageDep: string;
    configFiles: string[];
  };

  /**
   * Creates an adapter instance and runs the transform.
   * This is the framework-specific transform logic.
   */
  transform(appRoot: string, outputDir: string): Promise<void>;
}

export interface PipelineConfig {
  fixtureBasePath: string;
  buildTimeoutMs: number;
  emulatorTimeoutMs: number;
  emulatorPath: string;
  emulatorPort?: number;
  frameworkConfig: FrameworkConfig;
}

export interface PipelineResult {
  fixtureName: string;
  steps: StepResult[];
  passed: boolean;
  totalDurationMs: number;
}

export interface StepResult {
  name: "build" | "transform" | "emulate" | "cleanup";
  passed: boolean;
  durationMs: number;
  error?: string;
  details?: Record<string, unknown>;
}
