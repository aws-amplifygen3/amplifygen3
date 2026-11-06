// Copies the fancy-regex WASM binding into dist/ for the regex entry point.
// Only the runtime files are copied. The binding is CommonJS inside an ESM
// package, so a nested package.json carrying just `type` is written beside
// it; the source manifest's name and metadata belong to the workspace only.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(packageDir, "fancy-regex-wasm", "pkg");
const target = join(packageDir, "dist", "fancy-regex-wasm", "pkg");

mkdirSync(target, { recursive: true });
for (const file of [
  "fancy_regex_wasm_bg.wasm",
  "fancy_regex_wasm.js",
  "fancy_regex_wasm.d.ts",
]) {
  copyFileSync(join(source, file), join(target, file));
}
writeFileSync(
  join(target, "package.json"),
  JSON.stringify({ type: "commonjs" }, null, 2) + "\n",
);
