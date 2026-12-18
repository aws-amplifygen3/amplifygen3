import type { Nitro } from "nitropack";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { handleCompiled } from "./compiled-hook.js";
import {
  convertSwrToIsr,
  stampIsrCacheControlHeaders,
} from "./route-rule-normalizer.js";
import type { NitroRouteRule } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default () => ({
  extends: "node-server",
  entry: path.resolve(__dirname, "../src/runtime/proxy-entrypoint"),
  // Logs server-side render failures (5xx) that Nitro's error handler does
  // not; appended to the application's own plugins.
  plugins: [path.resolve(__dirname, "../src/runtime/render-error-logger")],
  serveStatic: true,
  sourceMap: false,
  output: {
    dir: "{{ rootDir }}/.amplify",
    serverDir: "{{ output.dir }}/compute/default",
    publicDir: "{{ output.dir }}/static{{ baseURL }}",
  },
  esbuild: {
    options: {
      target: "node20",
    },
  },
  // Inherited from node-server this says `index.mjs`, but the compiled hook
  // renames the entry to `index.js` (what the manifest declares), so Nitro's
  // "You can preview this build using …" line named a file that does not exist.
  commands: {
    preview: "node {{ output.serverDir }}/index.js",
  },
  hooks: {
    "rollup:before"(nitro: Nitro) {
      const routeRules = nitro.options.routeRules as unknown as Record<
        string,
        NitroRouteRule
      >;
      convertSwrToIsr(routeRules);
      stampIsrCacheControlHeaders(routeRules);
    },
    async compiled(nitro: Nitro) {
      await handleCompiled(nitro);
    },
  },
});
