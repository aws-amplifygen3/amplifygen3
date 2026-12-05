#!/usr/bin/env node

import { cwd } from "node:process";
import { build } from "./build.js";
import { renderFailure, wantsStack } from "./cli-failure.js";

const verbose = wantsStack(process.argv.slice(2));
const args = process.argv.slice(2).filter((a) => a !== "--verbose");

// Tolerate an optional leading `build` verb: the Amplify CLI invokes this
// adapter as `<bin> build`; direct users omit it. Both must build. An app root literally named "build" is not supported.
if (args[0] === "build") {
  args.shift();
}

const appRoot = args[0] ?? cwd();

build(appRoot).catch((error: unknown) => {
  console.error(renderFailure(error, verbose));
  process.exit(1);
});
