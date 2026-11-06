import * as path from "node:path";
import {
  existsSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";
import { build as esbuildBuild } from "esbuild";
import { bundleProxyEntrypoint } from "@aws-amplifygen3/nodejs-server-runtime/builder";
import type { Builder } from "@sveltejs/kit";
import { validateComputeBundleSize } from "./size_validator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class ComputeBundler {
  private outputDir: string;
  private computeName: string;

  constructor(outputDir: string, computeName: string) {
    this.outputDir = outputDir;
    this.computeName = computeName;
  }

  async bundle(builder: Builder, tmp: string): Promise<void> {
    const computeDir = path.join(this.outputDir, "compute", this.computeName);
    mkdirSync(computeDir, { recursive: true });

    builder.writeServer(tmp);

    const serverEntry = this.findServerEntry(tmp);
    if (!serverEntry) {
      throw new Error(
        "[sveltekit] Compute bundling failed: No server entry file produced by builder.writeServer",
      );
    }

    const serverDir = path.join(computeDir, "server");
    mkdirSync(serverDir, { recursive: true });

    const allEntryPoints = this.collectJsFiles(tmp);

    await esbuildBuild({
      entryPoints: allEntryPoints,
      bundle: true,
      splitting: true,
      platform: "node",
      format: "esm",
      target: "node20",
      outdir: serverDir,
      outbase: tmp,
      external: builtinModules.flatMap((m) => [m, `node:${m}`]),
    });

    const handlerEntry = this.resolveHandlerEntry();
    copyFileSync(handlerEntry, path.join(computeDir, "handler.js"));

    await bundleProxyEntrypoint({
      callerDir: __dirname,
      outfile: path.join(computeDir, "index.js"),
      searchPaths: [
        path.join("..", "..", "src", "runtime"),
        path.join("..", "runtime"),
        path.join("runtime"),
      ],
    });
  }

  async validateSize(): Promise<void> {
    const computeDir = path.join(this.outputDir, "compute", this.computeName);
    validateComputeBundleSize(computeDir);
  }

  private findServerEntry(dir: string): string | undefined {
    const candidates = ["index.js", "index.mjs"];
    for (const candidate of candidates) {
      const fullPath = path.join(dir, candidate);
      if (existsSync(fullPath)) {
        return fullPath;
      }
    }
    return undefined;
  }

  private collectJsFiles(dir: string): string[] {
    const files: string[] = [];
    const walk = (current: string) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
          files.push(fullPath);
        }
      }
    };
    walk(dir);
    return files;
  }

  private resolveHandlerEntry(): string {
    const candidates = [
      path.join(__dirname, "..", "..", "src", "runtime", "handler.js"),
      path.join(__dirname, "..", "runtime", "handler.js"),
      path.join(__dirname, "runtime", "handler.js"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    throw new Error(
      "[sveltekit] Compute bundling failed: handler.js runtime template not found. " +
        `Searched: ${candidates.join(", ")}`,
    );
  }
}
