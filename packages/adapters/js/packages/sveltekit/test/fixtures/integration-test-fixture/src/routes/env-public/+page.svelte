<script>
  // Dynamic public env on a prerendered page: the page imports
  // /<appDir>/env.js before it hydrates.
  import { env } from "$env/dynamic/public";

  let hydrated = $state(false);
  let clientEnv = $state("");
  $effect(() => {
    hydrated = true;
    clientEnv = env.PUBLIC_FIXTURE_ENV ?? "unset";
  });
</script>

<h1>Public env</h1>
<p data-env-public>{env.PUBLIC_FIXTURE_ENV ?? "unset"}</p>
<p data-hydrated>{hydrated}</p>
<p data-client-env>{clientEnv}</p>
