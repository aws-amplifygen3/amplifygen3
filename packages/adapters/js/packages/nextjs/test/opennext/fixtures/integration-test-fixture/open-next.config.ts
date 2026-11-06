import type { OpenNextConfig } from "@opennextjs/aws/types/open-next.js";

// OpenNext build configuration. The node wrapper/converter target the Amplify
// compute runtime (a plain Node HTTP server behind the runtime proxy).
const config = {
  default: {
    override: {
      wrapper: "node",
      converter: "node",
    },
  },
} satisfies OpenNextConfig;

export default config;
