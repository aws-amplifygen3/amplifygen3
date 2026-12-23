<script setup>
const count = ref(0);
const config = useRuntimeConfig();
const base = config.app.baseURL;
</script>

<template>
  <NuxtImg
    v-if="config.public.imagesEnabled"
    id="base-image"
    src="/sample.png"
    width="640"
    format="png"
  />
  <NuxtImg
    v-if="config.public.imagesEnabled"
    id="already-based-image"
    :src="`${base}sample.png`"
    width="640"
    format="png"
  />
  <button id="counter" @click="count++">Count: {{ count }}</button>
</template>

<style>
button {
  color: rebeccapurple;
}
</style>
