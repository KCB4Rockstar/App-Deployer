<script setup lang="ts">
// Requests from the servers' access logs (Caddy for dashboard clients, nginx for the old pm2 ones) and the servers'
// network traffic, with spikes marked: a 5- or 60-minute slot with more than 3x the usual requests.
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes, dateTime} from '@/lib/format'
import AreaChart from '@/components/ui/AreaChart.vue'
import Badge from '@/components/ui/Badge.vue'

const props = withDefaults(defineProps<{hours: 6 | 24 | 168 | 720; client?: string; serverId?: string; clusterId?: string; serverKind?: 'droplet' | 'local'; compact?: boolean; table?: boolean}>(), {table: true})
const q = useQuery({
  queryKey: computed(() => ['metrics.requests', props.hours, props.client ?? '', props.serverId ?? '', props.clusterId ?? '', props.serverKind ?? '']),
  queryFn: () => trpc.metrics.requests.query({hours: props.hours, client: props.client, serverId: props.serverId, clusterId: props.clusterId, serverKind: props.serverKind}),
  refetchInterval: 2 * 60_000,
})
const d = computed(() => q.data.value)
const perMin = computed(() => (d.value ? d.value.stepSeconds / 60 : 5))
const gapMs = computed(() => (d.value?.stepSeconds ?? 300) * 1000 * 2.5)
const num = (v: number) => (v >= 10_000 ? `${Math.round(v / 1000)}k` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : v >= 10 || Number.isInteger(v) ? String(Math.round(v)) : v.toFixed(1))
const rate = (v: number) => `${num(v)}/min`
const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`)
const pct = (v: number) => (v < 0.001 ? '<0.1%' : `${(v * 100).toFixed(1)}%`)
const per = (v: number) => `${bytes(v / ((d.value?.stepSeconds ?? 300) / 60))}/min`
const hasTimes = computed(() => d.value?.series.some((s) => s.avgMs !== null))
const notes = computed(() => (d.value?.coverage ?? []).filter((c) => c.note || c.sources.some((s) => s.error || s.skipped || !s.hasHost)))
const busier = (r: {perMinute: number; lastHourPerMinute: number}) => r.perMinute > 0 && r.lastHourPerMinute >= 3 * r.perMinute && r.lastHourPerMinute >= 5
</script>

<template>
  <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
  <p v-else-if="q.isLoading.value" class="text-sm text-fg-muted">Loading…</p>
  <div v-else-if="d" class="space-y-6">
    <p v-if="!d.series.length" class="text-sm text-fg-muted">
      No requests recorded yet. They're read every 2 minutes from servers whose agent is on 0.9.0 or later.
      <template v-if="serverId && d.coverage[0]?.note"> {{ d.coverage[0].note }}.</template>
    </p>
    <template v-else>
      <div class="grid gap-6 md:grid-cols-2">
        <div>
          <p class="mb-2 flex justify-between text-xs">
            <span class="font-medium">Requests</span>
            <span class="tabular text-fg-muted">{{ num(d.total) }} total · usually {{ rate(d.usual / perMin) }}</span>
          </p>
          <AreaChart
            :points="d.series.map((s) => ({at: s.at, value: s.perMinute}))"
            :format="rate"
            :gap-ms="gapMs"
            :reference="{value: d.spikeAt / perMin, label: 'spike (3× usual)'}"
            label="Requests per minute"
          />
        </div>
        <div>
          <p class="mb-2 flex justify-between text-xs">
            <span class="font-medium">Server errors (5xx)</span>
            <span class="tabular text-fg-muted">{{ num(d.series.reduce((n, s) => n + s.errors5, 0)) }} total</span>
          </p>
          <AreaChart :points="d.series.map((s) => ({at: s.at, value: s.errors5 / perMin}))" :format="rate" :gap-ms="gapMs" label="Server errors per minute" />
        </div>
        <div v-if="!compact">
          <p class="mb-2 flex justify-between text-xs">
            <span class="font-medium">Client errors (4xx)</span>
            <span class="tabular text-fg-muted">{{ num(d.series.reduce((n, s) => n + s.errors4, 0)) }} total</span>
          </p>
          <AreaChart :points="d.series.map((s) => ({at: s.at, value: s.errors4 / perMin}))" :format="rate" :gap-ms="gapMs" label="Client errors per minute" />
        </div>
        <div v-if="hasTimes">
          <p class="mb-2 text-xs font-medium">Average response time</p>
          <AreaChart
            :points="d.series.filter((s) => s.avgMs !== null).map((s) => ({at: s.at, value: s.avgMs!}))"
            :format="ms"
            :gap-ms="gapMs"
            label="Average response time"
          />
        </div>
      </div>

      <div v-if="d.spikes.length" class="text-xs">
        <p class="mb-1 font-medium">Spikes</p>
        <ul class="space-y-0.5 text-fg-muted">
          <li v-for="s in d.spikes.slice(-8).reverse()" :key="String(s.at)" class="tabular">
            {{ dateTime(s.at) }} — {{ rate(s.requests / perMin) }}<template v-if="s.times"> ({{ s.times.toFixed(1) }}× usual)</template>
          </li>
        </ul>
      </div>
    </template>

    <div v-if="d.traffic.length" class="grid gap-6 md:grid-cols-2">
      <div>
        <p class="mb-2 text-xs font-medium">Network in <span class="font-normal text-fg-muted">(everything the server{{ serverId ? '' : 's' }} received)</span></p>
        <AreaChart :points="d.traffic.map((t) => ({at: t.at, value: t.inBytes}))" :format="per" :gap-ms="gapMs" label="Network bytes in" />
      </div>
      <div>
        <p class="mb-2 text-xs font-medium">Network out <span class="font-normal text-fg-muted">(responses and the backends' own outgoing calls)</span></p>
        <AreaChart :points="d.traffic.map((t) => ({at: t.at, value: t.outBytes}))" :format="per" :gap-ms="gapMs" label="Network bytes out" />
      </div>
    </div>

    <div v-if="d.top.length && table" class="-mx-4 overflow-x-auto">
      <table class="w-full text-sm [&_td:not(:first-child)]:whitespace-nowrap [&_th]:whitespace-nowrap">
        <thead class="border-y border-border text-left text-xs text-fg-muted">
          <tr>
            <th class="px-4 py-2 font-medium">{{ client ? 'Hostname' : 'Deployment' }}</th>
            <th class="px-3 py-2 text-right font-medium">Requests</th>
            <th class="px-3 py-2 text-right font-medium">Share</th>
            <th class="px-3 py-2 text-right font-medium">Busiest minute</th>
            <th class="px-3 py-2 text-right font-medium">Last hour</th>
            <th class="px-3 py-2 text-right font-medium">4xx</th>
            <th class="px-3 py-2 text-right font-medium">5xx</th>
            <th v-if="hasTimes" class="px-3 py-2 text-right font-medium">Avg time</th>
            <th class="px-4 py-2 text-right font-medium">Sent</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in d.top.slice(0, compact ? 10 : 50)" :key="r.key" class="border-b border-border last:border-0">
            <td class="px-4 py-1.5">
              <RouterLink v-if="r.codename && !client" :to="`/deployments/${r.codename}`" class="font-medium hover:underline">{{ r.codename }}</RouterLink>
              <span v-else class="text-xs">{{ r.host ?? r.key }}</span>
              <span class="ml-2 text-xs text-fg-muted">{{ r.servers.join(', ') }}</span>
            </td>
            <td class="tabular px-3 py-1.5 text-right">{{ num(r.requests) }}</td>
            <td class="tabular px-3 py-1.5 text-right text-fg-muted">{{ pct(r.share) }}</td>
            <td class="tabular px-3 py-1.5 text-right">{{ rate(r.peakPerMinute) }}</td>
            <td class="tabular px-3 py-1.5 text-right">
              <Badge v-if="busier(r)" tone="warn" :title="`Usually ${rate(r.perMinute)}`">{{ rate(r.lastHourPerMinute) }}</Badge>
              <span v-else>{{ rate(r.lastHourPerMinute) }}</span>
            </td>
            <td class="tabular px-3 py-1.5 text-right" :class="r.errors4 / Math.max(r.requests, 1) > 0.2 && 'text-warn'">{{ num(r.errors4) }}</td>
            <td class="tabular px-3 py-1.5 text-right" :class="r.errors5 > 0 && 'text-bad'">{{ num(r.errors5) }}</td>
            <td v-if="hasTimes" class="tabular px-3 py-1.5 text-right">{{ r.avgMs === null ? '—' : ms(r.avgMs) }}</td>
            <td class="tabular px-4 py-1.5 text-right text-fg-muted">{{ bytes(r.bytes) }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <details v-if="notes.length && !compact" class="text-xs text-fg-muted">
      <summary class="cursor-pointer">What isn't counted ({{ notes.length }} server{{ notes.length === 1 ? '' : 's' }})</summary>
      <ul class="mt-2 space-y-2">
        <li v-for="c in notes" :key="c.serverId">
          <span class="font-medium text-fg">{{ c.name }}</span>
          <span v-if="c.note">: {{ c.note }}</span>
          <ul class="mt-0.5 ml-4 list-disc">
            <li v-for="s in c.sources.filter((s) => s.error || s.skipped || !s.hasHost)" :key="s.path">
              {{ s.kind }} {{ s.path }}:
              <template v-if="s.error">{{ s.error }}</template>
              <template v-else-if="s.skipped">more was written between reads than one read takes, so some requests weren't counted</template>
              <template v-else>its log format doesn't include the hostname, so its requests are counted under {{ s.hosts?.length === 1 ? s.hosts[0] : `log:${s.path}` }}</template>
            </li>
          </ul>
        </li>
      </ul>
    </details>
  </div>
</template>
