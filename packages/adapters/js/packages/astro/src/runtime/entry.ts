import { createApp } from "astro/app/entrypoint";
import { createHandler, startServer } from "./server.js";

/**
 * Server entrypoint for Astro >= 6 (`entrypointResolution: "auto"`). Astro
 * bundles this module as `server/entry.mjs`; `createApp()` carries the
 * build's manifest, and the server is started during module evaluation, as
 * the compute proxy expects.
 */
const app = createApp();

export const handler = createHandler(app);
export default handler;

startServer(app);
