<script setup lang="ts">
// A search field with a clear button. "/" anywhere on the page (outside a field) puts the cursor in it.
import {onBeforeUnmount, onMounted, ref} from 'vue'
import {Search, X} from 'lucide-vue-next'

const model = defineModel<string>({required: true})
defineProps<{placeholder?: string}>()
const input = ref<HTMLInputElement | null>(null)

function onKey(e: KeyboardEvent) {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return
  const t = e.target as HTMLElement | null
  if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return
  if (document.querySelector('[role="dialog"]')) return
  e.preventDefault()
  input.value?.focus()
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="relative w-72 max-w-full">
    <Search class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-fg-muted" />
    <input
      ref="input"
      v-model="model"
      type="search"
      :placeholder="placeholder ?? 'Search'"
      :aria-label="placeholder ?? 'Search'"
      class="h-9 w-full rounded-md border border-border bg-panel pr-8 pl-8 text-sm outline-none placeholder:text-fg-muted/70 focus:border-fg-muted [&::-webkit-search-cancel-button]:hidden"
      @keydown.esc="model = ''"
    />
    <button v-if="model" type="button" class="absolute top-1/2 right-2 -translate-y-1/2 text-fg-muted hover:text-fg" aria-label="Clear the search" @click="(model = ''), input?.focus()">
      <X class="size-4" />
    </button>
  </div>
</template>
