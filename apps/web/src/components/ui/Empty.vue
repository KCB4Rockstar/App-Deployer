<script setup lang="ts">
defineProps<{title: string; body?: string}>()
</script>

<template>
  <div class="px-6 py-10 text-center">
    <p class="text-sm font-medium">{{ title }}</p>
    <p v-if="body" class="mx-auto mt-1 max-w-md text-sm text-fg-muted">{{ body }}</p>
    <div v-if="$slots.default" class="mt-4 flex justify-center"><slot /></div>
  </div>
</template>
