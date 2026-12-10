<script setup>
const count = ref(0);
</script>

<template>
  <button id="counter" @click="count++">Count: {{ count }}</button>
</template>

<style>
button {
  color: rebeccapurple;
}
</style>
