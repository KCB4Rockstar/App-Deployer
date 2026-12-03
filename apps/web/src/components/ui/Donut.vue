<script setup lang="ts">
// Part of a whole as a donut: the used part in the chart colour, the rest as a quiet track, the percentage in the
// middle and "used of total" under the title. Hovering a part shows its amount.
import {computed, ref} from 'vue'

const props = withDefaults(
  defineProps<{
    title: string
    used: number
    total: number
    format: (v: number) => string
    /** What the rest is called in the hover readout. */
    restLabel?: string
    size?: number
  }>(),
  {restLabel: 'free', size: 84},
)

const R = 40
const C = 2 * Math.PI * R
const STROKE = 11
/** The surface gap between the two parts, in the same units as the circle. */
const GAP = 2.5
const share = computed(() => (props.total > 0 ? Math.min(1, Math.max(0, props.used / props.total)) : 0))
const usedLen = computed(() => Math.max(0, share.value * C - (share.value > 0 && share.value < 1 ? GAP : 0)))
const restLen = computed(() => Math.max(0, (1 - share.value) * C - (share.value > 0 && share.value < 1 ? GAP : 0)))
const hover = ref<'used' | 'rest' | null>(null)
const pctText = computed(() => `${Math.round(share.value * 100)}%`)
</script>

<template>
  <figure class="flex items-center gap-3" :aria-label="`${title}: ${format(used)} used of ${format(total)}, ${pctText}`">
    <div class="relative shrink-0" :style="{width: `${size}px`, height: `${size}px`}" @pointerleave="hover = null">
      <svg viewBox="0 0 100 100" class="size-full -rotate-90" aria-hidden="true">
        <!-- The rest first, starting where the used part ends, so the two never overlap. -->
        <circle
          v-if="restLen > 0"
          cx="50"
          cy="50"
          :r="R"
          fill="none"
          class="stroke-border"
          :stroke-width="hover === 'rest' ? STROKE + 2 : STROKE"
          :stroke-dasharray="`${restLen} ${C}`"
          :stroke-dashoffset="-(share * C + (share > 0 && share < 1 ? GAP / 2 : 0))"
          @pointerenter="hover = 'rest'"
        />
        <circle
          v-if="usedLen > 0"
          cx="50"
          cy="50"
          :r="R"
          fill="none"
          class="stroke-chart"
          :stroke-width="hover === 'used' ? STROKE + 2 : STROKE"
          :stroke-dasharray="`${usedLen} ${C}`"
          :stroke-dashoffset="-(share > 0 && share < 1 ? GAP / 2 : 0)"
          @pointerenter="hover = 'used'"
        />
      </svg>
      <span class="tabular pointer-events-none absolute inset-0 flex items-center justify-center text-sm font-semibold">{{ pctText }}</span>
      <span
        v-if="hover"
        class="pointer-events-none absolute -top-7 left-1/2 z-10 -translate-x-1/2 rounded-md border border-border bg-panel px-2 py-0.5 text-xs whitespace-nowrap shadow-sm"
      >
        <span class="tabular font-medium">{{ format(hover === 'used' ? used : Math.max(0, total - used)) }}</span>
        {{ hover === 'used' ? 'used' : restLabel }}
      </span>
    </div>
    <figcaption class="min-w-0 text-xs">
      <p class="text-fg-muted">{{ title }}</p>
      <p class="tabular">{{ format(used) }}</p>
      <p class="tabular text-fg-muted">of {{ format(total) }}</p>
    </figcaption>
  </figure>
</template>
