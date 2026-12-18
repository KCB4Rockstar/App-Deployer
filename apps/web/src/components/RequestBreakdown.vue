<script setup lang="ts">
// Every client's requests on one server (or cluster), sortable: how much each one gets, its busiest minute, the last
// hour against its usual rate, errors and response times. Hostnames that don't belong to a client are listed as-is.
import {computed, ref} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import Badge from '@/components/ui/Badge.vue'

const props = defineProps<{hours: 6 | 24 | 168 | 720; serverId?: string; clusterId?: string}>()
const q = useQuery({
  queryKey: computed(() => ['metrics.requests', props.hours, '', props.serverId ?? '', props.clusterId ?? '']),
  queryFn: () => trpc.metrics.requests.query({hours: props.hours, serverId: props.serverId, clusterId: props.clusterId}),
  refetchInterval: 2 * 60_000,
})
type Row = NonNullable<typeof q.data.value>['top'][number]
type Key = 'name' | 'requests' | 'perMinute' | 'peakPerMinute' | 'lastHourPerMinute' | 'errors4' | 'errors5' | 'avgMs' | 'maxMs' | 'bytes'
const sortKey = ref<Key>('requests')
const desc = ref(true)
function sortBy(k: Key) {
  if (sortKey.value === k) desc.value = !desc.value
  else [sortKey.value, desc.value] = [k, k !== 'name']
}
const name = (r: Row) => r.codename ?? r.host ?? r.key
const rows = computed(() => {
  const list = [...(q.data.value?.top ?? [])]
  const k = sortKey.value
  const val = (r: Row) => (k === 'name' ? name(r) : (r[k] ?? -1))
  list.sort((a, b) => {
    const [x, y] = [val(a), val(b)]
    const c = typeof x === 'string' ? x.localeCompare(y as string) : (x as number) - (y as number)
    return desc.value ? -c : c
  })
  return list
})
const most = computed(() => Math.max(1, ...rows.value.map((r) => r.requests)))
const hasTimes = computed(() => rows.value.some((r) => r.avgMs !== null))

const count = (v: number) => (v >= 10_000 ? `${Math.round(v / 1000)}k` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v)))
const rate = (v: number) => (v === 0 ? '0' : v < 0.1 ? '<0.1' : v < 10 ? v.toFixed(1) : count(v)) + '/min'
const ms = (v: number | null) => (v === null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`)
const busier = (r: Row) => r.perMinute > 0 && r.lastHourPerMinute >= 3 * r.perMinute && r.lastHourPerMinute >= 5
const COLS: {key: Key; label: string; title?: string}[] = [
  {key: 'requests', label: 'Requests'},
  {key: 'perMinute', label: 'Average', title: 'Average requests per minute over the range'},
  {key: 'peakPerMinute', label: 'Busiest minute'},
  {key: 'lastHourPerMinute', label: 'Last hour', title: 'Requests per minute over the last hour'},
  {key: 'errors4', label: '4xx'},
  {key: 'errors5', label: '5xx'},
]
const thClass = 'px-3 py-2 text-right font-medium'
</script>

<template>
  <p v-if="q.error.value" class="px-4 py-6 text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
  <p v-else-if="q.isLoading.value" class="px-4 py-6 text-sm text-fg-muted">Loading…</p>
  <p v-else-if="!rows.length" class="px-4 py-6 text-sm text-fg-muted">
    No requests recorded in this range.<template v-if="q.data.value?.coverage[0]?.note"> {{ q.data.value.coverage[0].note }}.</template>
  </p>
  <table v-else class="w-full text-sm">
    <thead class="border-b border-border text-left text-xs text-fg-muted">
      <tr>
        <th class="px-4 py-2 font-medium">
          <button type="button" class="hover:text-fg" @click="sortBy('name')">Deployment{{ sortKey === 'name' ? (desc ? ' ↓' : ' ↑') : '' }}</button>
        </th>
        <th v-for="c in COLS" :key="c.key" :class="thClass" :title="c.title">
          <button type="button" class="hover:text-fg" @click="sortBy(c.key)">{{ c.label }}{{ sortKey === c.key ? (desc ? ' ↓' : ' ↑') : '' }}</button>
        </th>
        <th v-if="hasTimes" :class="thClass">
          <button type="button" class="hover:text-fg" @click="sortBy('avgMs')">Avg time{{ sortKey === 'avgMs' ? (desc ? ' ↓' : ' ↑') : '' }}</button>
        </th>
        <th v-if="hasTimes" :class="thClass">
          <button type="button" class="hover:text-fg" @click="sortBy('maxMs')">Slowest{{ sortKey === 'maxMs' ? (desc ? ' ↓' : ' ↑') : '' }}</button>
        </th>
        <th class="px-4 py-2 text-right font-medium">
          <button type="button" class="hover:text-fg" @click="sortBy('bytes')">Sent{{ sortKey === 'bytes' ? (desc ? ' ↓' : ' ↑') : '' }}</button>
        </th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="r in rows" :key="r.key" class="border-b border-border last:border-0">
        <td class="px-4 py-1.5">
          <RouterLink v-if="r.codename" :to="`/deployments/${r.codename}`" class="font-medium hover:underline">{{ r.codename }}</RouterLink>
          <span v-else class="text-xs text-fg-muted" title="Not matched to a deployment">{{ r.host ?? r.key }}</span>
        </td>
        <td class="px-3 py-1.5 text-right">
          <div class="flex items-center justify-end gap-2">
            <span class="hidden h-1.5 w-20 overflow-hidden rounded-full bg-muted sm:block" aria-hidden="true">
              <span class="block h-full rounded-full bg-chart" :style="{width: `${(r.requests / most) * 100}%`}" />
            </span>
            <span class="tabular w-12">{{ count(r.requests) }}</span>
          </div>
        </td>
        <td class="tabular px-3 py-1.5 text-right text-fg-muted">{{ rate(r.perMinute) }}</td>
        <td class="tabular px-3 py-1.5 text-right">{{ rate(r.peakPerMinute) }}</td>
        <td class="tabular px-3 py-1.5 text-right">
          <Badge v-if="busier(r)" tone="warn" :title="`Usually ${rate(r.perMinute)}`">{{ rate(r.lastHourPerMinute) }}</Badge>
          <span v-else>{{ rate(r.lastHourPerMinute) }}</span>
        </td>
        <td class="tabular px-3 py-1.5 text-right" :class="r.errors4 / Math.max(r.requests, 1) > 0.2 && 'text-warn'">{{ count(r.errors4) }}</td>
        <td class="tabular px-3 py-1.5 text-right" :class="r.errors5 > 0 && 'text-bad'">{{ count(r.errors5) }}</td>
        <td v-if="hasTimes" class="tabular px-3 py-1.5 text-right">{{ ms(r.avgMs) }}</td>
        <td v-if="hasTimes" class="tabular px-3 py-1.5 text-right text-fg-muted">{{ ms(r.maxMs) }}</td>
        <td class="tabular px-4 py-1.5 text-right text-fg-muted">{{ bytes(r.bytes) }}</td>
      </tr>
    </tbody>
  </table>
</template>
