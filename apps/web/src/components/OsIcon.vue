<script setup lang="ts">
// The logo of a server's operating system, shown before its name: Windows for a machine running the agent in WSL,
// Ubuntu, any other Linux, or a plain server shape while the agent hasn't reported yet.
import {computed} from 'vue'
import {Server, Terminal} from 'lucide-vue-next'

const props = defineProps<{os?: string | null; wsl?: boolean | null}>()
const kind = computed(() => (props.wsl ? 'windows' : !props.os ? 'unknown' : /ubuntu/i.test(props.os) ? 'ubuntu' : 'linux'))
const label = computed(() =>
  props.wsl ? `Windows (agent in ${props.os ?? 'WSL'})` : props.os ?? 'Operating system not reported yet',
)
</script>

<template>
  <span class="inline-flex size-4 shrink-0 items-center justify-center align-[-2px]" :title="label" role="img" :aria-label="label">
    <svg v-if="kind === 'windows'" viewBox="0 0 16 16" class="size-3.5" fill="#0078D4" aria-hidden="true">
      <rect x="0" y="0" width="7.5" height="7.5" />
      <rect x="8.5" y="0" width="7.5" height="7.5" />
      <rect x="0" y="8.5" width="7.5" height="7.5" />
      <rect x="8.5" y="8.5" width="7.5" height="7.5" />
    </svg>
    <svg v-else-if="kind === 'ubuntu'" viewBox="0 0 16 16" class="size-4" aria-hidden="true">
      <circle cx="8" cy="8" r="8" fill="#E95420" />
      <circle cx="8" cy="8" r="3.6" fill="none" stroke="#fff" stroke-width="1.4" />
      <circle cx="3.6" cy="8" r="1.5" fill="#fff" stroke="#E95420" stroke-width="0.8" />
      <circle cx="10.2" cy="4.2" r="1.5" fill="#fff" stroke="#E95420" stroke-width="0.8" />
      <circle cx="10.2" cy="11.8" r="1.5" fill="#fff" stroke="#E95420" stroke-width="0.8" />
    </svg>
    <Terminal v-else-if="kind === 'linux'" class="size-4 text-fg-muted" aria-hidden="true" />
    <Server v-else class="size-4 text-fg-muted" aria-hidden="true" />
  </span>
</template>
