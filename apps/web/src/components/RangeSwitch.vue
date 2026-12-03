<script setup lang="ts">
// How far back the usage graphs go.
const hours = defineModel<6 | 24 | 168 | 720>({required: true})
const RANGES = [
  {h: 6, label: '6h'},
  {h: 24, label: '24h'},
  {h: 168, label: '7d'},
  {h: 720, label: '30d'},
] as const
</script>

<template>
  <div class="flex rounded-md border border-border p-0.5 text-xs" role="group" aria-label="Graph range">
    <button
      v-for="r in RANGES"
      :key="r.h"
      type="button"
      :aria-pressed="hours === r.h"
      :class="['rounded px-2.5 py-1', hours === r.h ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']"
      @click="hours = r.h"
    >
      {{ r.label }}
    </button>
  </div>
</template>
