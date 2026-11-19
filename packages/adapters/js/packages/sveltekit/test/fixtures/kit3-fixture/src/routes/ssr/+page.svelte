<script>
  export let data;
</script>

<h1>SSR Page</h1>
<p data-testid="ssr-marker">Server-rendered per request at: {data.renderedAt}</p>
<a href="/">Home</a>
