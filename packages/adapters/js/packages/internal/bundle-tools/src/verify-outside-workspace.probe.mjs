// Probe run by verifyOutsideWorkspace inside the consumer-shaped copy.
//
// Loads the artifact's entry with no workspace on the resolution path and
// checks the expectations passed as JSON in argv[2]. Lives in the package as a
// plain file (copied beside the artifact at run time) so it is ordinary,
// readable code rather than a string assembled by the helper.
//
// Expectations shape — see VerifyOutsideWorkspaceOptions:
//   {
//     entry: string,              absolute path of the module to import
//     layoutRoot: string,         realpath of the directory holding node_modules
//     expectFunctions?: string[],
//     expectStrings?: string[],
//     expectDefault?: "function" | { methods: string[] },
//     esbuild?: string            declared esbuild version or range, if declared
//   }
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import path from "node:path";

const expectations = JSON.parse(process.argv[2]);
const fail = (message) => {
  throw new Error(message);
};

const m = await import(expectations.entry);

for (const name of expectations.expectFunctions ?? []) {
  if (typeof m[name] !== "function") fail(`export ${name} is not a function`);
}
for (const name of expectations.expectStrings ?? []) {
  if (typeof m[name] !== "string") fail(`export ${name} is not a string`);
}
if (expectations.expectDefault === "function") {
  if (typeof m.default !== "function") fail("default export is not a function");
} else if (expectations.expectDefault) {
  for (const method of expectations.expectDefault.methods) {
    if (typeof m.default?.[method] !== "function") {
      fail(`default export lacks method ${method}`);
    }
  }
}

// Which esbuild the artifact reaches: the copy inside the consumer layout, never
// another one on the build host. With an exact declaration the version must
// match as well. Both sides are realpaths: Node realpaths what it resolves, and
// the layout root was realpath'd by the helper, so a symlinked temp directory
// (macOS's /var -> /private/var) compares equal.
if (expectations.esbuild !== undefined) {
  const require = createRequire(expectations.entry);
  const resolved = realpathSync(require.resolve("esbuild/package.json"));
  const inside = resolved.startsWith(expectations.layoutRoot + path.sep);
  if (!inside)
    fail(`esbuild resolved outside the consumer layout: ${resolved}`);
  const found = require("esbuild/package.json").version;
  const exact = /^\d+\.\d+\.\d+$/.test(expectations.esbuild);
  if (exact && found !== expectations.esbuild) {
    fail(
      `esbuild ${found} resolved, package.json declares ${expectations.esbuild}`,
    );
  }
}
