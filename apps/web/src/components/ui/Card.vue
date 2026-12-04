<script setup lang="ts">
/** scroll: a long table or list scrolls inside the card (its header row stays in place) instead of stretching the page. */
defineProps<{title?: string; description?: string; flush?: boolean; scroll?: boolean}>()
</script>

<template>
  <section class="rounded-lg border border-border bg-panel">
    <header v-if="title || $slots.actions" class="flex items-start justify-between gap-4 border-b border-border px-4 py-3">
      <div>
        <h2 class="text-sm font-semibold">{{ title }}</h2>
        <p v-if="description" class="mt-0.5 text-xs text-fg-muted">{{ description }}</p>
      </div>
      <div class="flex shrink-0 items-center gap-2"><slot name="actions" /></div>
    </header>
    <!-- Wide tables scroll sideways on narrow screens instead of squeezing. -->
    <div
      :class="[
        flush ? 'overflow-x-auto' : 'p-4',
        scroll && 'max-h-[28rem] overflow-y-auto [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10 [&_thead]:bg-panel [&_thead]:shadow-[0_1px_0_var(--color-border)]',
      ]"
    >
      <slot />
    </div>
  </section>
</template>
