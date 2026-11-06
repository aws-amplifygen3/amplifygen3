import { execSync } from "child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ScaffoldOptions {
  svelteKitVersion?: string;
}

// Absolute path to the built Amplify SvelteKit adapter. `vite build` runs this
// adapter, whose `adapt` hook emits `.amplify/deployment-manifest.json` — so the
// snapshot test needs no separate post-build step.
const AMPLIFY_ADAPTER = path
  .resolve(fileURLToPath(import.meta.url), "..", "..", "..", "dist", "index.js")
  .replace(/\\/g, "/");

const SVELTE_CONFIG = `import adapter from ${JSON.stringify(AMPLIFY_ADAPTER)};

export default {
  kit: {
    adapter: adapter(),
  },
};
`;

const VITE_CONFIG = `import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [sveltekit()],
});
`;

const APP_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    %sveltekit.head%
  </head>
  <body>
    <div>%sveltekit.body%</div>
  </body>
</html>
`;

const INDEX_PAGE = `<h1>Home</h1>
<p>Welcome to the SvelteKit test app</p>
`;

const ABOUT_PAGE = `<h1>About</h1>
<p>This is the about page</p>
`;

const ABOUT_PAGE_CONFIG = `export const prerender = true;
`;

const API_HELLO = `import { json } from "@sveltejs/kit";

export function GET() {
  return json({ message: "hello" });
}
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

export async function scaffoldFixture(
  outputDir: string,
  options: ScaffoldOptions = {},
): Promise<string> {
  const svelteKitVersion = options.svelteKitVersion ?? "^2.0.0";
  const appDir = path.join(outputDir, "sveltekit-app");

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
    name: "test-sveltekit-app",
    private: true,
    type: "module",
    scripts: {
      build: "vite build",
      dev: "vite dev",
    },
    devDependencies: {
      "@sveltejs/kit": svelteKitVersion,
      "@sveltejs/vite-plugin-svelte": "^4.0.0",
      svelte: "^5.0.0",
      vite: "^5.0.0",
    },
  };

  await ensureDir(appDir);

  await writeJson(path.join(appDir, "package.json"), packageJson);
  await writeFile(path.join(appDir, "svelte.config.js"), SVELTE_CONFIG);
  await writeFile(path.join(appDir, "vite.config.js"), VITE_CONFIG);

  await writeFile(path.join(appDir, "src", "app.html"), APP_HTML);
  await writeFile(
    path.join(appDir, "src", "routes", "+page.svelte"),
    INDEX_PAGE,
  );
  await writeFile(
    path.join(appDir, "src", "routes", "about", "+page.svelte"),
    ABOUT_PAGE,
  );
  await writeFile(
    path.join(appDir, "src", "routes", "about", "+page.js"),
    ABOUT_PAGE_CONFIG,
  );
  await writeFile(
    path.join(appDir, "src", "routes", "api", "hello", "+server.js"),
    API_HELLO,
  );

  await ensureDir(path.join(appDir, "static"));
  await fsp.writeFile(path.join(appDir, "static", "favicon.png"), "");

  execSync("npm install", { cwd: appDir, stdio: "pipe" });
  execSync("npx vite build", { cwd: appDir, stdio: "pipe" });

  return appDir;
}

export async function cleanFixture(baseDir: string): Promise<void> {
  await fsp.rm(baseDir, { recursive: true, force: true });
}
