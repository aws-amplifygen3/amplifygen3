import fs from "fs-extra";
import * as path from "path";

export interface ErrorPageInfo {
  sourcePath: string;
  destFilename: string;
  statusCode: number;
}

export interface AstroRedirectRule {
  source: string;
  destination: string;
  statusCode: number;
  /**
   * Dynamic segment names of the source route in path order, spelled the way
   * Astro reports them (`"slug"`, `"...rest"`). Used to rewrite `[param]` /
   * `[...param]` references in `destination` into the `$N` capture references
   * the manifest expects (see `transformRedirectRule`). Astro's compiled route
   * regex emits exactly one capture group per param, in this order.
   */
  params?: string[];
}

/**
 * Extracts the dynamic segment names from an Astro route pattern such as
 * `/blog/[lang]/[...slug]` → `["lang", "...slug"]`. Optional-rest segments
 * `[[...slug]]` report as `"...slug"`, matching Astro's own `params` list.
 */
export function extractRouteParams(routePattern: string): string[] {
  const params: string[] = [];
  const re = /\[\[?(\.\.\.)?([^\]]+?)\]\]?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(routePattern)) !== null) {
    params.push(`${match[1] ?? ""}${match[2]}`);
  }
  return params;
}

export interface AstroRewriteRule {
  source: string;
  destination: string;
}

const VALID_REDIRECT_STATUS_CODES = [301, 302, 307, 308];

export function parseRedirects(distPath: string): AstroRedirectRule[] {
  const rules: AstroRedirectRule[] = [];

  // 1. Parse from the serialized manifest (redirect-type routes)
  const entryPath = path.join(distPath, "server", "entry.mjs");
  if (fs.existsSync(entryPath)) {
    try {
      const content = fs.readFileSync(entryPath, "utf-8");
      const marker = "deserializeManifest(";
      const startIdx = content.indexOf(marker);
      if (startIdx !== -1) {
        const jsonStart = startIdx + marker.length;
        let depth = 0;
        let jsonEnd = jsonStart;
        for (let i = jsonStart; i < content.length; i++) {
          if (content[i] === "{" || content[i] === "[") depth++;
          else if (content[i] === "}" || content[i] === "]") depth--;
          if (depth === 0) {
            jsonEnd = i + 1;
            break;
          }
        }
        const manifest = JSON.parse(content.slice(jsonStart, jsonEnd));
        if (manifest?.routes) {
          for (const routeInfo of manifest.routes) {
            const rd = routeInfo.routeData;
            if (rd?.type === "redirect" && rd.route && rd.redirect) {
              const destination =
                typeof rd.redirect === "string"
                  ? rd.redirect
                  : rd.redirect.destination;
              const statusCode =
                typeof rd.redirect === "object" ? rd.redirect.status : 301;
              if (destination) {
                rules.push({
                  source: rd.route,
                  destination,
                  statusCode,
                  params: Array.isArray(rd.params)
                    ? rd.params
                    : extractRouteParams(rd.route),
                });
              }
            }
          }
        }
      }
    } catch {
      // Fall through to _redirects file parsing
    }
  }

  // 2. Parse from _redirects file (Netlify-style, supplementary)
  const redirectsFile = path.join(distPath, "_redirects");
  if (fs.existsSync(redirectsFile)) {
    const content = fs.readFileSync(redirectsFile, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const parts = trimmed.split(/\s+/);
      if (parts.length !== 3) {
        console.warn(
          `[astro] Warning: Malformed _redirects line (expected 3 fields): "${trimmed}"`,
        );
        continue;
      }

      const [source, destination, statusCodeStr] = parts;
      const statusCode = parseInt(statusCodeStr, 10);
      if (
        isNaN(statusCode) ||
        !VALID_REDIRECT_STATUS_CODES.includes(statusCode)
      ) {
        console.warn(
          `[astro] Warning: Malformed _redirects line (invalid status code "${statusCodeStr}"): "${trimmed}"`,
        );
        continue;
      }

      // Avoid duplicates from manifest
      if (
        !rules.some((r) => r.source === source && r.destination === destination)
      ) {
        rules.push({ source, destination, statusCode });
      }
    }
  }

  return rules;
}

export function detectErrorPages(distPath: string): ErrorPageInfo[] {
  const pages: ErrorPageInfo[] = [];
  for (const [filename, statusCode] of [
    ["404.html", 404],
    ["500.html", 500],
  ] as const) {
    // Check root first, then client/ for hybrid builds
    let sourcePath = path.join(distPath, filename);
    if (!fs.existsSync(sourcePath)) {
      sourcePath = path.join(distPath, "client", filename);
    }
    if (fs.existsSync(sourcePath)) {
      pages.push({ sourcePath, destFilename: filename, statusCode });
    }
  }
  return pages;
}
