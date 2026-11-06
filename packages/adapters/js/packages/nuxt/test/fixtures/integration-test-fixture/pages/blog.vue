<template>
  <main>
    <h1>Blog (SWR)</h1>
    <p data-testid="swr-marker">
      Cached via the SWR route rule (/blog => swr: 300).
    </p>
    <p>Rendered at {{ renderedAt }}</p>
    <NuxtLink to="/">Home</NuxtLink>
  </main>
</template>

<script setup lang="ts">
const renderedAt = new Date().toISOString();
</script>
