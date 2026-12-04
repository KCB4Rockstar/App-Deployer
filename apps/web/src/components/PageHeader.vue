<script setup lang="ts">
defineProps<{title: string; description?: string}>()
</script>

<template>
  <div class="mb-6 flex items-end justify-between gap-4">
    <div>
      <slot name="crumbs" />
      <h1 class="flex items-center gap-2 text-xl font-semibold tracking-tight"><slot name="icon" />{{ title }}</h1>
      <p v-if="description" class="mt-1 text-sm text-fg-muted">{{ description }}</p>
    </div>
    <div class="flex items-center gap-2"><slot /></div>
  </div>
</template>
