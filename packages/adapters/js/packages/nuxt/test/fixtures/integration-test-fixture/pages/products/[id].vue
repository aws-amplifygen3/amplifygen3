<template>
  <main>
    <h1>Product {{ id }}</h1>
    <p data-testid="isr-marker">
      Cached via the ISR route rule (/products/** => isr: 60).
    </p>
    <p>Rendered at {{ renderedAt }}</p>
    <NuxtLink to="/">Home</NuxtLink>
  </main>
</template>

<script setup lang="ts">
const route = useRoute();
const id = route.params.id;
const renderedAt = new Date().toISOString();
</script>
