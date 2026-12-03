<script setup lang="ts">
// One series over time: a 2px line over a light fill, a dashed reference line (a limit) if given, and a crosshair
// with the value and time on hover. Gaps in the data (the dashboard wasn't running) break the line.
import {computed, ref} from 'vue'

const props = withDefaults(
  defineProps<{
    points: {at: string | Date; value: number}[]
    /** Formats a value for the hover readout and the axis labels. */
    format: (v: number) => string
    /** Top of the scale; defaults to a little above the highest value or the reference. */
    max?: number
    reference?: {value: number; label: string} | null
    /** What the chart shows, for screen readers. */
    label: string
    height?: number
    /** Points further apart than this break the line. */
    gapMs?: number
  }>(),
  {height: 120, reference: null, max: undefined, gapMs: 20 * 60_000},
)

const W = 600
const pts = computed(() => props.points.map((p) => ({t: new Date(p.at).getTime(), v: p.value})))
const t0 = computed(() => pts.value[0]?.t ?? 0)
const t1 = computed(() => pts.value.at(-1)?.t ?? 1)
const top = computed(() => {
  if (props.max !== undefined) return props.max
  const hi = Math.max(...pts.value.map((p) => p.v), props.reference?.value ?? 0, 1)
  return hi * 1.15
})
const x = (t: number) => (t1.value === t0.value ? W : ((t - t0.value) / (t1.value - t0.value)) * W)
const y = (v: number) => props.height - Math.min(1, v / top.value) * (props.height - 4) - 1

/** Runs of points without a long gap between them. */
const runs = computed(() => {
  const out: {t: number; v: number}[][] = []
  for (const p of pts.value) {
    const last = out.at(-1)
    if (last && p.t - last.at(-1)!.t <= props.gapMs) last.push(p)
    else out.push([p])
  }
  return out
})
const line = (run: {t: number; v: number}[]) => run.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('')
const area = (run: {t: number; v: number}[]) => `${line(run)}L${x(run.at(-1)!.t).toFixed(1)},${props.height}L${x(run[0]!.t).toFixed(1)},${props.height}Z`

const hover = ref<number | null>(null)
const box = ref<HTMLElement | null>(null)
function move(e: PointerEvent) {
  if (!pts.value.length) return
  const r = box.value!.getBoundingClientRect()
  const t = t0.value + ((e.clientX - r.left) / r.width) * (t1.value - t0.value)
  let best = 0
  for (let i = 1; i < pts.value.length; i++) if (Math.abs(pts.value[i]!.t - t) < Math.abs(pts.value[best]!.t - t)) best = i
  hover.value = best
}
const hp = computed(() => (hover.value === null ? null : (pts.value[hover.value] ?? null)))
const longRange = computed(() => t1.value - t0.value > 36 * 3600_000)
const time = (t: number) =>
  new Date(t).toLocaleString(undefined, longRange.value ? {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'} : {weekday: 'short', hour: 'numeric', minute: '2-digit'})
const axisTime = (t: number) => new Date(t).toLocaleString(undefined, longRange.value ? {month: 'short', day: 'numeric'} : {hour: 'numeric', minute: '2-digit'})
const summary = computed(() => {
  const last = pts.value.at(-1)
  return last ? `${props.label}: ${props.format(last.v)} at the latest sample, ${pts.value.length} samples since ${time(t0.value)}` : `${props.label}: no data yet`
})
</script>

<template>
  <div>
    <div ref="box" class="relative select-none" :style="{height: `${height}px`}" role="img" :aria-label="summary" @pointermove="move" @pointerleave="hover = null">
      <p v-if="pts.length < 2" class="flex h-full items-center justify-center rounded-md border border-dashed border-border px-3 text-center text-xs text-fg-muted">
        Not enough samples yet. One is recorded every 5 minutes while the dashboard runs.
      </p>
      <template v-else>
        <svg :viewBox="`0 0 ${W} ${height}`" preserveAspectRatio="none" class="absolute inset-0 size-full overflow-visible" aria-hidden="true">
          <line x1="0" :x2="W" :y1="height - 0.5" :y2="height - 0.5" class="stroke-border" vector-effect="non-scaling-stroke" />
          <line x1="0" :x2="W" :y1="y(top / 2)" :y2="y(top / 2)" class="stroke-border/60" stroke-dasharray="2 4" vector-effect="non-scaling-stroke" />
          <template v-for="(run, i) in runs" :key="i">
            <path :d="area(run)" class="fill-chart/12" />
            <path :d="line(run)" class="fill-none stroke-chart" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
          </template>
          <line
            v-if="reference && reference.value <= top"
            x1="0"
            :x2="W"
            :y1="y(reference.value)"
            :y2="y(reference.value)"
            class="stroke-fg-muted"
            stroke-dasharray="4 3"
            vector-effect="non-scaling-stroke"
          />
        </svg>
        <span class="tabular absolute top-0 left-1 text-[10px] text-fg-muted">{{ format(top) }}</span>
        <span class="tabular absolute left-1 text-[10px] text-fg-muted" :style="{top: `${y(top / 2) - 13}px`}">{{ format(top / 2) }}</span>
        <span v-if="reference && reference.value <= top" class="absolute right-1 text-[10px] text-fg-muted" :style="{top: `${y(reference.value) - 13}px`}">{{ reference.label }}</span>
        <template v-if="hp">
          <div class="pointer-events-none absolute inset-y-0 w-px bg-fg-muted/50" :style="{left: `${(x(hp.t) / W) * 100}%`}" />
          <div
            class="pointer-events-none absolute top-1 z-10 rounded-md border border-border bg-panel px-2 py-1 text-xs whitespace-nowrap shadow-sm"
            :style="x(hp.t) > W / 2 ? {right: `${100 - (x(hp.t) / W) * 100 + 1}%`} : {left: `${(x(hp.t) / W) * 100 + 1}%`}"
          >
            <span class="tabular font-medium">{{ format(hp.v) }}</span>
            <span class="ml-1 text-fg-muted">{{ time(hp.t) }}</span>
          </div>
        </template>
      </template>
    </div>
    <div v-if="pts.length >= 2" class="tabular mt-1 flex justify-between text-[10px] text-fg-muted">
      <span>{{ axisTime(t0) }}</span>
      <span>{{ axisTime(t1) }}</span>
    </div>
  </div>
</template>
