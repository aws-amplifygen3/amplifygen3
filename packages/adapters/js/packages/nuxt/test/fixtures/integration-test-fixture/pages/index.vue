<template>
  <main>
    <h1>SSR Home</h1>
    <p data-testid="ssr-marker">
      Server-rendered on demand at {{ renderedAt }}
    </p>
    <nav>
      <NuxtLink to="/about">About (static)</NuxtLink>
      <NuxtLink to="/products/1">Product 1 (ISR)</NuxtLink>
      <NuxtLink to="/blog">Blog (SWR)</NuxtLink>
      <NuxtLink to="/headers">Headers</NuxtLink>
    </nav>
  </main>
</template>

<script setup lang="ts">
// Default SSR page: rendered per request, no caching route rule.
const renderedAt = new Date().toISOString();
</script>
