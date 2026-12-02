<script setup lang="ts">
defineProps<{tone?: 'ok' | 'warn' | 'bad' | 'neutral'}>()
</script>

<template>
  <span
    :class="[
      'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap',
      tone === 'ok' && 'bg-ok/12 text-ok',
      tone === 'warn' && 'bg-warn/12 text-warn',
      tone === 'bad' && 'bg-bad/12 text-bad',
      (!tone || tone === 'neutral') && 'bg-muted text-fg-muted',
    ]"
  >
    <slot />
  </span>
</template>
