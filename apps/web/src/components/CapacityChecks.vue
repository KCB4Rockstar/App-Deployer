<script setup lang="ts">
// Whether a server and its database have room for one more client: memory, disk, database connections and disk. Red
// means it doesn't fit; going ahead then needs the box ticked (the dashboard refuses otherwise).
import {computed} from 'vue'
import {CheckCircle2, AlertTriangle, XCircle, HelpCircle} from 'lucide-vue-next'

const props = defineProps<{
  checks: {key: string; label: string; state: 'ok' | 'warn' | 'bad' | 'unknown'; detail: string}[] | undefined
  loading?: boolean
  error?: string | null
}>()
const override = defineModel<boolean>('override', {default: false})
const bad = computed(() => props.checks?.some((c) => c.state === 'bad') ?? false)
const ICON = {ok: CheckCircle2, warn: AlertTriangle, bad: XCircle, unknown: HelpCircle}
const TONE = {ok: 'text-ok', warn: 'text-warn', bad: 'text-bad', unknown: 'text-fg-muted'}
defineExpose({bad})
</script>

<template>
  <div class="rounded-md border border-border p-3 text-sm">
    <p class="mb-1.5 text-xs font-medium text-fg-muted">Room for it</p>
    <p v-if="loading" class="text-xs text-fg-muted">Checking the server and the database…</p>
    <p v-else-if="error" class="text-xs text-warn">Couldn't check: {{ error }}</p>
    <ul v-else class="space-y-1">
      <li v-for="c in checks ?? []" :key="c.key" class="flex items-start gap-2">
        <component :is="ICON[c.state]" :class="['mt-0.5 size-4 shrink-0', TONE[c.state]]" />
        <span><span class="font-medium">{{ c.label }}</span> <span class="text-fg-muted">{{ c.detail }}</span></span>
      </li>
    </ul>
    <label v-if="bad" class="mt-2 flex items-center gap-2 text-xs text-bad">
      <input v-model="override" type="checkbox" />
      Go ahead anyway: I know it doesn't fit.
    </label>
  </div>
</template>
