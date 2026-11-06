import { AstroBuildOutput } from "../types/astro_types.js";

export type BuildMode = "static" | "hybrid";

export type DeploymentManifest = {
  version: number;
  framework: {
    name: string;
    version: string;
  };
  routes: Array<{
    path: string;
    target: {
      kind: "Static" | "Compute";
      cacheControl?: string;
      src?: string;
    };
    fallback?: {
      kind: "Compute";
      src: string;
    };
  }>;
  computeResources: Array<{
    name: string;
    runtime: string;
    entrypoint: string;
    platform: string;
  }>;
};

export class DeployManifestGenerator {
  constructor(
    private computeName: string = "default",
    private buildMode: BuildMode = "hybrid",
    private buildOutput?: any, // AstroBuildOutput - optional for backward compatibility
  ) {}

  generate(): DeploymentManifest {
    const routes = this.generateRoutes();
    const computeResources = this.generateComputeResources();

    return {
      version: 1,
      framework: { name: "astro", version: "5.x" },
      routes,
      computeResources,
    };
  }

  private generateRoutes(): DeploymentManifest["routes"] {
    if (this.buildMode === "static") {
      const routes: DeploymentManifest["routes"] = [
        {
          path: "/_astro/*",
          target: {
            kind: "Static",
            cacheControl: "public, max-age=31536000, immutable",
          },
        },
      ];

      // Catch-all for other static files
      routes.push({
        path: "/*",
        target: {
          kind: "Static",
        },
      });

      return routes;
    }

    // Hybrid mode
    return [
      {
        path: "/_astro/*",
        target: {
          kind: "Static",
          cacheControl: "public, max-age=31536000, immutable",
        },
      },
      {
        path: "/*.*",
        target: {
          kind: "Static",
        },
        fallback: {
          kind: "Compute",
          src: this.computeName,
        },
      },
      {
        path: "/*",
        target: {
          kind: "Compute",
          src: this.computeName,
        },
      },
    ];
  }

  private generateComputeResources(): DeploymentManifest["computeResources"] {
    if (this.buildMode === "static") {
      return [];
    }

    return [
      {
        name: this.computeName,
        runtime: "nodejs24.x",
        entrypoint: "index.js",
        platform: "LITE_ARM",
      },
    ];
  }
}
