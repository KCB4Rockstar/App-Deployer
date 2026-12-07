<script setup lang="ts">
// Which DigitalOcean account a register dialog lists from, when there's more than one. Starts on the first and
// follows the list if the chosen one goes away.
import {computed, watch} from 'vue'

const id = defineModel<string>({required: true})
const props = defineProps<{providers: {id: string; kind: string; name: string; hasToken: boolean}[] | undefined}>()

const accounts = computed(() => props.providers?.filter((p) => p.kind === 'digitalocean' && p.hasToken) ?? [])
watch(
  accounts,
  (a) => {
    if (!a.some((x) => x.id === id.value)) id.value = a[0]?.id ?? ''
  },
  {immediate: true},
)
</script>

<template>
  <div v-if="accounts.length > 1" class="flex flex-wrap items-center gap-1">
    <span class="mr-1 text-xs font-medium text-fg-muted">Account</span>
    <button
      v-for="a in accounts"
      :key="a.id"
      type="button"
      :class="['rounded-md px-3 py-1 text-sm', a.id === id ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']"
      @click="id = a.id"
    >
      {{ a.name }}
    </button>
  </div>
</template>
