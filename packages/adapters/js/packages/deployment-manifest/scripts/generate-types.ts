/**
 * Regenerates src/types.ts from the JSON Schema. Run after editing
 * src/schema/deployment-specification.json.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateTypeScript } from "./schema-to-ts.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(
  here,
  "..",
  "src",
  "schema",
  "deployment-specification.json",
);
const typesPath = path.join(here, "..", "src", "types.ts");

const schema = JSON.parse(fs.readFileSync(schemaPath, "utf-8"));
fs.writeFileSync(
  typesPath,
  generateTypeScript({ schema, rootTypeName: "HostingManifest" }),
  "utf-8",
);
console.log(`Wrote ${path.relative(process.cwd(), typesPath)}`);
