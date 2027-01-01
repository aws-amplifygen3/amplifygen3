import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import * as viteExports from "vite";

const PARSEABLE = /\.[mc]?jsx?$/;
const FILE_LIMIT = 2_000;

export interface UnresolvedImport {
  /** The relative specifier as written. */
  specifier: string;
  /** Project-root-relative POSIX path of the importing file. */
  importer: string;
}

/**
 * Walks the entrypoint's static local import graph (`import`/`export … from`
 * declarations with `./` or `../` specifiers) and returns the specifiers that
 * do not resolve. A server whose static imports cannot resolve crashes at
 * startup, so packaging it would deploy a 502. A file produced by a build
 * that has not run yet shows up here first.
 *
 * Resolution follows Node's ESM rules, since a file with static import
 * declarations runs as an ES module: the specifier is a URL relative to the
 * importing module (query and fragment stripped, percent-escapes decoded)
 * and must name an existing file exactly. No extension guessing and no
 * directory indexes: `./parts/value` without `value` on disk fails at runtime
 * even when `value.mjs` exists, so it must fail here too.
 *
 * Everything else passes, because a false "unresolved" would wrongly
 * withhold a deployment: bare and `node:` specifiers, dynamic `import()`
 * (often guarded), `require()` (CommonJS resolution, often optional), files
 * the parser cannot read, and specifiers that do not parse as URLs.
 */
export function findUnresolvedLocalImports(
  root: string,
  entrypoint: string,
): UnresolvedImport[] {
  const unresolved: UnresolvedImport[] = [];
  const queue = [path.resolve(root, entrypoint)];
  const visited = new Set<string>();

  while (queue.length > 0 && visited.size < FILE_LIMIT) {
    const file = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);
    if (!PARSEABLE.test(file)) continue;

    let specifiers: string[];
    try {
      specifiers = staticImportSpecifiers(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }

    for (const specifier of specifiers) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        continue;
      }
      let resolved: string;
      try {
        const url = new URL(specifier, pathToFileURL(file));
        url.search = "";
        url.hash = "";
        resolved = fileURLToPath(url);
      } catch {
        continue;
      }
      let isFile = false;
      try {
        isFile = fs.statSync(resolved).isFile();
      } catch {
        // missing
      }
      if (!isFile) {
        unresolved.push({
          specifier,
          importer: path.relative(root, file).split(path.sep).join("/"),
        });
      } else if (!visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }
  return unresolved;
}

interface ProgramLike {
  body: Array<{
    type: string;
    source?: { type: string; value?: unknown } | null;
  }>;
}

// Vite 8 deprecates the Rollup-shaped `parseAst` re-export in favor of oxc's
// `parseSync`, which Vite 6 and 7 do not export, so use whichever the
// installed major provides. Both branches throw on code they cannot parse,
// and the caller skips that file.
const parser = viteExports as unknown as {
  parseSync?: (
    filename: string,
    code: string,
    options?: { lang?: "js"; preserveParens?: boolean },
  ) => { program: ProgramLike; errors: unknown[] };
  parseAst: (
    code: string,
    options?: { allowReturnOutsideFunction?: boolean },
  ) => ProgramLike;
};

function parseProgram(code: string): ProgramLike {
  if (typeof parser.parseSync === "function") {
    const result = parser.parseSync("file.js", code, {
      lang: "js",
      preserveParens: false,
    });
    if (result.errors.length > 0) {
      throw new Error("parse failed");
    }
    return result.program;
  }
  return parser.parseAst(code, { allowReturnOutsideFunction: true });
}

function staticImportSpecifiers(code: string): string[] {
  const program = parseProgram(code);
  const specifiers: string[] = [];
  for (const node of program.body) {
    if (
      node.type !== "ImportDeclaration" &&
      node.type !== "ExportAllDeclaration" &&
      node.type !== "ExportNamedDeclaration"
    ) {
      continue;
    }
    const value = node.source?.value;
    if (typeof value === "string") specifiers.push(value);
  }
  return specifiers;
}
