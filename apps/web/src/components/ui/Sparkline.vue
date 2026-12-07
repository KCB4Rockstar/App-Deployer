<script setup lang="ts">
// A small trend line for a table cell: one series, no axes, scaled to its own low and high. Gaps in the data (the
// dashboard wasn't running) break the line. The title says the range it covers.
import {computed} from 'vue'

const props = withDefaults(
  defineProps<{
    points: {at: string | Date; value: number}[]
    format: (v: number) => string
    width?: number
    height?: number
    gapMs?: number
  }>(),
  {width: 88, height: 22, gapMs: 20 * 60_000},
)

const pts = computed(() => props.points.map((p) => ({t: new Date(p.at).getTime(), v: p.value})))
const lo = computed(() => Math.min(...pts.value.map((p) => p.v)))
const hi = computed(() => Math.max(...pts.value.map((p) => p.v)))
const x = (t: number) => {
  const t0 = pts.value[0]!.t
  const t1 = pts.value.at(-1)!.t
  return t1 === t0 ? props.width : ((t - t0) / (t1 - t0)) * (props.width - 2) + 1
}
// A flat series sits in the middle instead of on the floor.
const y = (v: number) => (hi.value === lo.value ? props.height / 2 : props.height - 2 - ((v - lo.value) / (hi.value - lo.value)) * (props.height - 4))
const path = computed(() => {
  let d = ''
  let prev: number | null = null
  for (const p of pts.value) {
    d += `${prev !== null && p.t - prev <= props.gapMs ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`
    prev = p.t
  }
  return d
})
const title = computed(() => (pts.value.length ? `Low ${props.format(lo.value)}, high ${props.format(hi.value)}` : ''))
</script>

<template>
  <svg v-if="pts.length >= 2" :width="width" :height="height" :viewBox="`0 0 ${width} ${height}`" class="shrink-0 overflow-visible" role="img" :aria-label="title">
    <title>{{ title }}</title>
    <path :d="path" class="fill-none stroke-chart" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" />
    <circle :cx="x(pts.at(-1)!.t)" :cy="y(pts.at(-1)!.v)" r="2" class="fill-chart" />
  </svg>
  <span v-else :style="{width: `${width}px`}" class="inline-block shrink-0 text-center text-[10px] text-fg-muted">no trend yet</span>
</template>
