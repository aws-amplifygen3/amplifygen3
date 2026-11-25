/**
 * Logs server-side render failures that Nuxt and Nitro do not.
 *
 * Nitro's error handler writes a `[request error]` line only for errors it
 * considers unhandled or fatal. A page whose setup code throws during
 * server-side rendering is turned into an ordinary error with status 500
 * before it reaches that handler, so the visitor gets a 500 and the server
 * log stays silent. The `error` hook on the Nitro app still fires for every
 * captured error, so this plugin logs the 5xx responses that would otherwise
 * leave no trace. Errors Nitro already logs, and client errors (4xx), are
 * left alone.
 *
 * Compiled by the application's nitro/rollup build without a TypeScript
 * transform, so this file is plain JavaScript.
 */

/**
 * Whether an error reaching the Nitro `error` hook needs a log line from us.
 * Exported for tests.
 */
export function shouldLogRenderError(error) {
  if (!error || typeof error !== "object") return false;
  // Nitro's own handler logs these.
  if (error.unhandled || error.fatal) return false;
  const status = Number(error.statusCode ?? error.status ?? 500);
  return !(status >= 100 && status < 500);
}

/** One line per failure: method, path, status, then the error itself. */
export function formatRenderError(error, event) {
  const method = event?.method ?? "-";
  const path = event?.path ?? "-";
  const status = error?.statusCode ?? error?.status ?? 500;
  return `[render error] [${method}] ${path} -> ${status}`;
}

export default function renderErrorLogger(nitroApp) {
  nitroApp.hooks.hook("error", (error, context) => {
    if (!shouldLogRenderError(error)) return;
    console.error(formatRenderError(error, context?.event), error);
  });
}
