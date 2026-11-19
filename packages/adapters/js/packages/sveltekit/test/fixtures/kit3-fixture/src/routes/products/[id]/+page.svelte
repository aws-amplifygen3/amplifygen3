<script>
  export let data;
</script>

<h1>Product {data.id}</h1>
<p data-testid="isr-marker">
  Server-rendered on demand and cached at the edge via setHeaders(Cache-Control).
</p>
<p>Rendered at: {data.renderedAt}</p>
<a href="/">Home</a>
