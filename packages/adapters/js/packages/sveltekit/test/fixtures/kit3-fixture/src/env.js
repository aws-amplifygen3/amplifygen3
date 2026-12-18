import { defineEnvVars } from "@sveltejs/kit/env";

export const variables = defineEnvVars({
  PUBLIC_FIXTURE_ENV: {
    public: true,
    schema: (value) => value ?? "unset",
  },
});
