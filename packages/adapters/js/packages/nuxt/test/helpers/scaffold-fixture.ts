import { execSync } from "child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ScaffoldOptions {
  nuxtVersion?: string;
}

// Absolute path to the built Amplify Nuxt preset. `nuxt build` runs this preset,
// whose `compiled` hook emits `.amplify/deployment-manifest.json` — so the
// snapshot test needs no separate post-build step.
const AMPLIFY_PRESET = path
  .resolve(
    fileURLToPath(import.meta.url),
    "..",
    "..",
    "..",
    "dist",
    "preset.js",
  )
  .replace(/\\/g, "/");

const NUXT_CONFIG_V3 = `// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  nitro: {
    preset: ${JSON.stringify(AMPLIFY_PRESET)},
    // Prerender /about via the supported nitro.prerender.routes mechanism.
    // The Amplify preset detects prerendered pages from nitro.prerender.routes;
    // it deliberately does not honor routeRules.*.prerender.
    prerender: {
      routes: ["/about"],
    },
  },
  app: {
    baseURL: "/",
  },
});
`;

// Nuxt 4 uses the same defineNuxtConfig but defaults to app/ directory structure.
// We use the same config — Nuxt 4 auto-detects the project structure.
const NUXT_CONFIG_V4 = `// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: "2025-01-01",
  nitro: {
    preset: ${JSON.stringify(AMPLIFY_PRESET)},
    prerender: {
      routes: ["/about"],
    },
  },
  app: {
    baseURL: "/",
  },
});
`;

const APP_VUE = `<template>
  <div>
    <NuxtPage />
  </div>
</template>
`;

const INDEX_PAGE = `<template>
  <div>
    <h1>Home</h1>
    <p>Welcome to the Nuxt test app</p>
  </div>
</template>
`;

const ABOUT_PAGE = `<template>
  <div>
    <h1>About</h1>
    <p>This is the about page</p>
  </div>
</template>
`;

const API_HELLO = `export default defineEventHandler(() => {
  return { message: "hello" };
});
`;

async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
}

async function writeFile(filePath: string, content: string): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await fsp.writeFile(filePath, content);
}

async function writeJson(
  filePath: string,
  data: Record<string, unknown>,
): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await fsp.writeFile(filePath, JSON.stringify(data, null, 2));
}

/**
 * Determines if the nuxt version spec targets Nuxt 4+.
 * Handles patterns like "^4.0.0", "~4.1.0", "4.x", ">=4.0.0", "latest".
 */
function isNuxt4(nuxtVersion: string): boolean {
  // Extract the first digit from the version spec
  const match = nuxtVersion.match(/(\d+)/);
  if (!match) return false;
  return parseInt(match[1], 10) >= 4;
}

export async function scaffoldFixture(
  outputDir: string,
  options: ScaffoldOptions = {},
): Promise<string> {
  const nuxtVersion = options.nuxtVersion ?? "^3.14.0";
  const useV4Layout = isNuxt4(nuxtVersion);
  const appDir = path.join(outputDir, "nuxt-app");

  // If already built (Amplify manifest present), skip
  const manifestPath = path.join(
    appDir,
    ".amplify",
    "deployment-manifest.json",
  );
  if (fs.existsSync(manifestPath)) {
    return appDir;
  }

  const packageJson = {
    name: "test-nuxt-app",
    private: true,
    type: "module",
    scripts: {
      build: "nuxt build",
      dev: "nuxt dev",
    },
    dependencies: {
      nuxt: nuxtVersion,
    },
  };

  await ensureDir(appDir);

  // Write package.json
  await writeJson(path.join(appDir, "package.json"), packageJson);

  // Write nuxt.config.ts
  await writeFile(
    path.join(appDir, "nuxt.config.ts"),
    useV4Layout ? NUXT_CONFIG_V4 : NUXT_CONFIG_V3,
  );

  if (useV4Layout) {
    // Nuxt 4 default: app/ directory for application code, server/ at root
    await writeFile(path.join(appDir, "app", "app.vue"), APP_VUE);
    await writeFile(path.join(appDir, "app", "pages", "index.vue"), INDEX_PAGE);
    await writeFile(path.join(appDir, "app", "pages", "about.vue"), ABOUT_PAGE);
  } else {
    // Nuxt 3: flat structure at project root
    await writeFile(path.join(appDir, "app.vue"), APP_VUE);
    await writeFile(path.join(appDir, "pages", "index.vue"), INDEX_PAGE);
    await writeFile(path.join(appDir, "pages", "about.vue"), ABOUT_PAGE);
  }

  // Server API route (always at project root for both v3 and v4)
  await writeFile(path.join(appDir, "server", "api", "hello.ts"), API_HELLO);

  // Static asset (always at project root)
  await ensureDir(path.join(appDir, "public"));
  await fsp.writeFile(path.join(appDir, "public", "favicon.ico"), "");

  // Install dependencies
  execSync("npm install", { cwd: appDir, stdio: "pipe" });

  // Build the Nuxt app
  execSync("npx nuxt build", { cwd: appDir, stdio: "pipe" });

  return appDir;
}

export async function cleanFixture(baseDir: string): Promise<void> {
  await fsp.rm(baseDir, { recursive: true, force: true });
}
