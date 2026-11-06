import fs from "node:fs";
import path from "node:path";

const NEXT_INTERNAL_TAG_PREFIX = "_N_T_";

export function hasUserCacheTags(pathname: string, distDir: string): boolean {
  const metaPath = path.join(
    distDir,
    "server",
    "app",
    pathname === "/" ? "index.meta" : `${pathname.slice(1)}.meta`,
  );
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
    const tags: string = meta?.headers?.["x-next-cache-tags"] ?? "";
    return tags
      .split(",")
      .some((t: string) => t && !t.startsWith(NEXT_INTERNAL_TAG_PREFIX));
  } catch {
    return false;
  }
}
