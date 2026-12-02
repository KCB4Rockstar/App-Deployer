<script setup lang="ts">
defineProps<{label: string; hint?: string; error?: string | null}>()
</script>

<template>
  <label class="block space-y-1.5">
    <span class="text-xs font-medium text-fg-muted">{{ label }}</span>
    <slot />
    <span v-if="error" class="block text-xs text-bad">{{ error }}</span>
    <span v-else-if="hint" class="block text-xs text-fg-muted">{{ hint }}</span>
  </label>
</template>
