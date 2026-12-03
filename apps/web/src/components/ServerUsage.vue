<script setup lang="ts">
// A server's memory and disk use over time.
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import AreaChart from '@/components/ui/AreaChart.vue'

const props = defineProps<{serverId: string; name: string; hours: 6 | 24 | 168 | 720}>()
const q = useQuery({
  queryKey: computed(() => ['metrics.server', props.serverId, props.hours]),
  queryFn: () => trpc.metrics.server.query({id: props.serverId, hours: props.hours}),
  refetchInterval: 5 * 60_000,
})
const alerts = useQuery({queryKey: ['alerts.settings'], queryFn: () => trpc.alerts.settings.query()})
const diskLimit = computed(() => (alerts.data.value?.enabled && alerts.data.value.rules.disk ? alerts.data.value.diskPercent / 100 : null))
const percent = (v: number) => `${Math.round(v * 100)}%`
const last = computed(() => q.data.value?.at(-1))
</script>

<template>
  <div class="grid gap-6 md:grid-cols-2">
    <div>
      <p class="mb-2 flex justify-between text-xs">
        <span class="font-medium">Memory</span>
        <span v-if="last" class="tabular text-fg-muted">{{ bytes(last.memUsedBytes) }} of {{ bytes(last.memTotalBytes) }}</span>
      </p>
      <AreaChart :points="(q.data.value ?? []).map((h) => ({at: h.at, value: h.memUsedBytes / h.memTotalBytes}))" :format="percent" :max="1" :label="`${name} memory used`" />
    </div>
    <div>
      <p class="mb-2 flex justify-between text-xs">
        <span class="font-medium">Disk</span>
        <span v-if="last" class="tabular text-fg-muted">{{ bytes(last.diskUsedBytes) }} of {{ bytes(last.diskTotalBytes) }}</span>
      </p>
      <AreaChart
        :points="(q.data.value ?? []).map((h) => ({at: h.at, value: h.diskUsedBytes / h.diskTotalBytes}))"
        :format="percent"
        :max="1"
        :reference="diskLimit ? {value: diskLimit, label: `alert at ${percent(diskLimit)}`} : null"
        :label="`${name} disk used`"
      />
    </div>
  </div>
</template>
