<script setup lang="ts">
import {ref} from 'vue'
import {Check, Copy} from 'lucide-vue-next'

const props = defineProps<{text: string}>()
const copied = ref(false)
async function copy() {
  await navigator.clipboard.writeText(props.text)
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}
</script>

<template>
  <div class="relative rounded-md border border-border bg-muted">
    <pre class="overflow-x-auto p-3 pr-10 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">{{ text }}</pre>
    <button class="absolute top-2 right-2 rounded p-1 text-fg-muted hover:bg-panel" :aria-label="copied ? 'Copied' : 'Copy'" @click="copy">
      <Check v-if="copied" class="size-4 text-ok" />
      <Copy v-else class="size-4" />
    </button>
  </div>
</template>
