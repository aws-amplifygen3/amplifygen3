import { execSync } from "child_process";
import * as fs from "fs-extra";
import * as path from "path";

export type Bundler = "turbopack" | "webpack";

/** Next 16.3 builds with Turbopack unless `--webpack` is passed. */
export const DEFAULT_BUNDLER: Bundler = "turbopack";

export function nextBuildScript(bundler: Bundler = DEFAULT_BUNDLER): string {
  switch (bundler) {
    case "turbopack":
      return "next build";
    case "webpack":
      return "next build --webpack";
    default:
      throw new Error(
        `Unsupported bundler ${JSON.stringify(bundler)}; expected "turbopack" or "webpack".`,
      );
  }
}

export function nextBuildCommand(bundler: Bundler = DEFAULT_BUNDLER): string {
  return `npx ${nextBuildScript(bundler)}`;
}

export interface ScaffoldOptions {
  nextVersion?: string;
  reactVersion?: string;
  nextConfigOverride?: string;
  bundler?: Bundler;
  /** Runs after `npm install`, before `next build`: e.g. to install more packages. */
  beforeBuild?: (appDir: string) => void;
}

const BUNDLED_ADAPTER_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "dist",
  "bundle",
  "adapter.mjs",
);

function nextConfig(adapterPath: string): string {
  return `/** @type {import('next').NextConfig} */
module.exports = {
  output: "standalone",
  generateBuildId: () => "build-id",
  outputFileTracingRoot: __dirname,
  adapterPath: ${JSON.stringify(adapterPath)},
};
`;
}

const TSCONFIG = {
  compilerOptions: {
    lib: ["dom", "dom.iterable", "esnext"],
    allowJs: true,
    skipLibCheck: true,
    strict: false,
    noEmit: true,
    incremental: true,
    esModuleInterop: true,
    module: "esnext",
    moduleResolution: "bundler",
    resolveJsonModule: true,
    isolatedModules: true,
    jsx: "react-jsx",
    target: "ES2017",
    plugins: [{ name: "next" }],
  },
  include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  exclude: ["node_modules"],
};

const ROUTES: Record<string, { path: string; content: string }> = {
  layout: {
    path: "app/layout.tsx",
    content: `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (<html lang="en"><body>{children}</body></html>);
}
`,
  },
  home: {
    path: "app/page.tsx",
    content: `export default function Home() {
  return (<main><h1>Home</h1></main>);
}
`,
  },
  about: {
    path: "app/about/page.tsx",
    content: `export default function About() { return <h1>About</h1>; }
`,
  },
  isr: {
    path: "app/isr/page.tsx",
    content: `export const revalidate = 30;

export default function IsrPage() {
  return (<section><h1>ISR</h1><p>{new Date().toISOString()}</p></section>);
}
`,
  },
  apiHello: {
    path: "app/api/hello/route.ts",
    content: `export async function GET() { return Response.json({ message: "hello" }); }
`,
  },
};

export async function scaffoldFixture(
  outputDir: string,
  options: ScaffoldOptions = {},
): Promise<string> {
  const nextVersion = options.nextVersion ?? "^16.2.0";
  const reactVersion = options.reactVersion ?? "^19.0.0";
  const bundler = options.bundler ?? DEFAULT_BUNDLER;
  const buildScript = nextBuildScript(bundler);
  const appDir = path.join(outputDir, "app-router");

  if (
    await fs.pathExists(
      path.join(appDir, ".amplify", "deployment-manifest.json"),
    )
  ) {
    return appDir;
  }

  const packageJson = {
    name: "test-app-router",
    private: true,
    scripts: { build: buildScript },
    dependencies: {
      next: nextVersion,
      react: reactVersion,
      "react-dom": reactVersion,
    },
    devDependencies: {
      typescript: "^5.4.5",
      "@types/node": "^20.0.0",
      "@types/react": "^19.0.0",
    },
  };

  await fs.ensureDir(appDir);
  await fs.writeJson(path.join(appDir, "package.json"), packageJson, {
    spaces: 2,
  });
  await fs.writeFile(
    path.join(appDir, "next.config.js"),
    options.nextConfigOverride ?? nextConfig(BUNDLED_ADAPTER_PATH),
  );
  await fs.writeJson(path.join(appDir, "tsconfig.json"), TSCONFIG, {
    spaces: 2,
  });
  await fs.ensureDir(path.join(appDir, "public"));
  await fs.writeFile(path.join(appDir, "public", "favicon.ico"), "");

  for (const route of Object.values(ROUTES)) {
    const filePath = path.join(appDir, route.path);
    await fs.ensureDir(path.dirname(filePath));
    await fs.writeFile(filePath, route.content);
  }

  execSync("npm install", { cwd: appDir, stdio: "pipe" });
  options.beforeBuild?.(appDir);
  execSync(nextBuildCommand(bundler), { cwd: appDir, stdio: "pipe" });

  return appDir;
}

export async function cleanFixture(appDir: string): Promise<void> {
  await fs.remove(appDir);
}
