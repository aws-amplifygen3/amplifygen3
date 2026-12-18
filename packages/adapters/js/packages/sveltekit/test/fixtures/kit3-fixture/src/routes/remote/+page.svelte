<script>
  import { buildInfo, echo, greet, record } from "../../lib/fixture.remote.js";

  let result = $state("");
  let hydrated = $state(false);
  $effect(() => {
    hydrated = true;
  });
</script>

<h1>Remote functions</h1>
<p data-hydrated>{hydrated}</p>
<button onclick={async () => (result = await echo("clicked"))}>query</button>
<button onclick={async () => (result = await record("clicked"))}>command</button>
<button onclick={async () => (result = await buildInfo())}>prerender</button>
<p data-remote-result>{result}</p>
<form {...greet}>
  <input {...greet.fields.name.as("text")} />
  <button>form</button>
</form>
<p data-form-result>{greet.result ?? ""}</p>
