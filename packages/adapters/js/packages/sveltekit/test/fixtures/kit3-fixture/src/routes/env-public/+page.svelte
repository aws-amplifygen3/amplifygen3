<script>
  // A public, non-static variable on a prerendered page: the page imports
  // /<appDir>/env.js before it hydrates.
  import { PUBLIC_FIXTURE_ENV } from "$app/env/public";

  let hydrated = $state(false);
  let clientEnv = $state("");
  $effect(() => {
    hydrated = true;
    clientEnv = PUBLIC_FIXTURE_ENV;
  });
</script>

<h1>Public env</h1>
<p data-env-public>{PUBLIC_FIXTURE_ENV}</p>
<p data-hydrated>{hydrated}</p>
<p data-client-env>{clientEnv}</p>
