<script setup lang="ts">
// A database cluster's total size and connections over time, against its storage and connection limit.
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import AreaChart from '@/components/ui/AreaChart.vue'

const props = defineProps<{clusterId: string; name: string; hours: 6 | 24 | 168 | 720}>()
const q = useQuery({
  queryKey: computed(() => ['metrics.cluster', props.clusterId, props.hours]),
  queryFn: () => trpc.metrics.cluster.query({id: props.clusterId, hours: props.hours}),
  refetchInterval: 5 * 60_000,
})
const samples = computed(() => q.data.value?.samples ?? [])
const last = computed(() => samples.value.at(-1))
const storage = computed(() => q.data.value?.storageBytes ?? null)
</script>

<template>
  <div class="grid gap-6 md:grid-cols-2">
    <div>
      <p class="mb-2 flex justify-between text-xs">
        <span class="font-medium">Size</span>
        <span v-if="last" class="tabular text-fg-muted">{{ bytes(last.sizeBytes) }}<template v-if="storage"> of {{ bytes(storage) }}</template> · {{ last.databases }} databases</span>
      </p>
      <AreaChart
        :points="samples.map((h) => ({at: h.at, value: h.sizeBytes}))"
        :format="bytes"
        :reference="storage ? {value: storage, label: `storage ${bytes(storage)}`} : null"
        :label="`${name} total size`"
      />
    </div>
    <div>
      <p class="mb-2 flex justify-between text-xs">
        <span class="font-medium">Connections</span>
        <span v-if="last" class="tabular text-fg-muted">{{ last.connections }} of {{ last.maxConnections }}</span>
      </p>
      <AreaChart
        :points="samples.map((h) => ({at: h.at, value: h.connections}))"
        :format="(v) => String(Math.round(v))"
        :max="last ? last.maxConnections * 1.05 : undefined"
        :reference="last ? {value: last.maxConnections, label: `limit ${last.maxConnections}`} : null"
        :label="`${name} connections in use`"
      />
    </div>
  </div>
</template>
