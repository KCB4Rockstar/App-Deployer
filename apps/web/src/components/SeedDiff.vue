<script setup lang="ts">
// What differs between a seeded report in a client's database and its seed: per path in the template, the seed's
// value (red, -) against the report's (green, +). Long or multi-line values (SQL) as a line diff.
import {computed} from 'vue'
import {lineDiff, type DiffLine} from '@/lib/lineDiff'

type Change = {path: string; seed: string | null; current: string | null}
const props = defineProps<{changes: Change[]}>()

const rows = computed(() =>
  props.changes.map((c) => {
    const long = (v: string | null) => v != null && (v.includes('\n') || v.length > 90)
    const lines: DiffLine[] | null =
      c.seed == null
        ? (c.current ?? '').split('\n').map((text) => ({kind: 'add', text}))
        : c.current == null
          ? c.seed.split('\n').map((text) => ({kind: 'del', text}))
          : long(c.seed) || long(c.current)
            ? lineDiff(c.seed, c.current)
            : null
    const note = c.seed == null ? 'only in the edited report' : c.current == null ? 'only in the seed' : ''
    return {...c, lines, note}
  }),
)
</script>

<template>
  <div class="space-y-2">
    <div v-for="r in rows" :key="r.path" class="rounded border border-border">
      <div class="flex items-baseline gap-2 border-b border-border bg-muted/40 px-2 py-1">
        <span class="font-mono text-xs">{{ r.path }}</span>
        <span v-if="r.note" class="text-xs text-fg-muted">{{ r.note }}</span>
      </div>
      <pre v-if="r.lines" class="max-h-80 overflow-auto py-1 font-mono text-xs leading-5"><template v-for="(l, i) in r.lines" :key="i"><div
        v-if="l.kind === 'fold'" class="px-2 text-fg-muted">⋯ {{ l.count }} unchanged line{{ l.count === 1 ? '' : 's' }}</div><div
        v-else :class="['px-2 whitespace-pre-wrap break-all', l.kind === 'del' && 'bg-bad/10 text-bad', l.kind === 'add' && 'bg-ok/10 text-ok']">{{ l.kind === 'del' ? '- ' : l.kind === 'add' ? '+ ' : '  ' }}{{ l.text }}</div></template></pre>
      <div v-else class="space-y-0.5 px-2 py-1 font-mono text-xs">
        <div class="break-all text-bad">- {{ r.seed }}</div>
        <div class="break-all text-ok">+ {{ r.current }}</div>
      </div>
    </div>
  </div>
</template>
