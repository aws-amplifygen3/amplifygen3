// Refuses any package manager other than npm. Runs before dependencies are
// installed, so it can rely on nothing in node_modules. Every package manager
// sets npm_config_user_agent when it runs lifecycle scripts; a bare `node`
// invocation (no agent) is left alone.
//
// The workspace has one lockfile, package-lock.json. An install through pnpm,
// yarn or bun would write a second one and resolve dependencies differently
// from CI and the release build.
const agent = process.env.npm_config_user_agent;
if (agent && !agent.startsWith("npm/")) {
  console.error(
    "\nThis workspace is installed with npm; see CONTRIBUTING.md.\n" +
      `Detected: ${agent.split(" ")[0]}\n` +
      "Run: npm ci\n",
  );
  process.exit(1);
}
