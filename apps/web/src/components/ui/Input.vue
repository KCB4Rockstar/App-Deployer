<script setup lang="ts">
const model = defineModel<string | number>()
defineProps<{type?: string; placeholder?: string; autocomplete?: string; mono?: boolean}>()
</script>

<template>
  <input
    v-model="model"
    :type="type ?? 'text'"
    :placeholder="placeholder"
    :autocomplete="autocomplete"
    :class="[
      'h-9 w-full rounded-md border border-border bg-panel px-3 text-sm outline-none placeholder:text-fg-muted/70 focus:border-fg-muted',
      mono && 'font-mono',
    ]"
  />
</template>
