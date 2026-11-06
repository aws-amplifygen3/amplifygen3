import { execSync } from "child_process";
import * as fs from "fs-extra";
import * as path from "path";

export interface ScaffoldOptions {
  nextVersion?: string;
  reactVersion?: string;
  nextConfigOverride?: string;
}

const NEXT_CONFIG = `/** @type {import('next').NextConfig} */
module.exports = {
  output: "standalone",
  generateBuildId: () => "build-id",
  outputFileTracingRoot: __dirname,
};
`;

const OPEN_NEXT_CONFIG = `const config = {
  default: {
    override: {
      wrapper: "node",
      converter: "node",
    },
  },
};

export default config;
`;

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
    jsx: "preserve",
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
  blogSlug: {
    path: "app/blog/[slug]/page.tsx",
    content: `export default async function BlogPost({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <h1>Blog: {slug}</h1>;
}
`,
  },
  apiHello: {
    path: "app/api/hello/route.ts",
    content: `export async function GET() { return Response.json({ message: "hello" }); }
`,
  },
  apiUsers: {
    path: "app/api/users/route.ts",
    content: `export async function GET() { return Response.json([{ id: 1, name: "Alice" }]); }
`,
  },
  actionsPage: {
    path: "app/actions/page.tsx",
    content: `import { submitForm } from "./submit";
export default function ActionsPage() {
  return (<form action={submitForm}><button type="submit">Submit</button></form>);
}
`,
  },
  actionsSubmit: {
    path: "app/actions/submit.ts",
    content: `"use server";
export async function submitForm(formData: FormData) {
  console.log("action:", formData.get("name"));
}
`,
  },
};

export async function scaffoldFixture(
  outputDir: string,
  options: ScaffoldOptions = {},
): Promise<string> {
  const nextVersion = options.nextVersion ?? "^16.0.0";
  const reactVersion = options.reactVersion ?? "^19.0.0";
  const appDir = path.join(outputDir, "app-router");

  if (
    await fs.pathExists(
      path.join(appDir, ".next", "required-server-files.json"),
    )
  ) {
    return appDir;
  }

  const packageJson = {
    name: "test-app-router",
    private: true,
    scripts: { build: "next build" },
    dependencies: {
      next: nextVersion,
      react: reactVersion,
      "react-dom": reactVersion,
    },
  };

  await fs.ensureDir(appDir);
  await fs.writeJson(path.join(appDir, "package.json"), packageJson, {
    spaces: 2,
  });
  await fs.writeFile(
    path.join(appDir, "next.config.js"),
    options.nextConfigOverride ?? NEXT_CONFIG,
  );
  await fs.writeFile(
    path.join(appDir, "open-next.config.ts"),
    OPEN_NEXT_CONFIG,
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
  execSync("npx next build", { cwd: appDir, stdio: "pipe" });

  return appDir;
}

export async function cleanFixture(appDir: string): Promise<void> {
  await fs.remove(appDir);
}
