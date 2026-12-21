<script setup>
const count = ref(0);
</script>

<template>
  <main>
    <NuxtImg id="density-image" src="/sample.png" width="640" format="png" />
    <NuxtImg id="override-image" src="/sample.png" width="500" format="png" />
    <NuxtImg
      id="responsive-image"
      src="/sample.png"
      width="640"
      sizes="100vw sm:50vw md:640px"
      format="png"
    />
    <button id="counter" @click="count++">Count: {{ count }}</button>
  </main>
</template>
