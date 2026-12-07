<script setup lang="ts">
// Usage over time for every client, server and database cluster. The Overview has what's happening now; this has the trend.
import {computed, ref} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import RangeSwitch from '@/components/RangeSwitch.vue'
import ServerUsage from '@/components/ServerUsage.vue'
import ClusterUsage from '@/components/ClusterUsage.vue'
import RequestUsage from '@/components/RequestUsage.vue'
import ClientUsageTable from '@/components/ClientUsageTable.vue'

const hours = ref<6 | 24 | 168 | 720>(24)
const resources = useQuery({queryKey: ['metrics.resources'], queryFn: () => trpc.metrics.resources.query()})
// Cloud servers and local servers (at client sites) are shown apart, each with its own requests total.
const serverGroups = computed(() => {
  const all = resources.data.value?.servers ?? []
  return [
    {kind: 'droplet' as const, title: 'Cloud servers', rows: all.filter((s) => s.kind !== 'local')},
    {kind: 'local' as const, title: 'Local servers', rows: all.filter((s) => s.kind === 'local')},
  ].filter((g) => g.rows.length)
})
</script>

<template>
  <PageHeader title="Analytics" description="Requests, memory, disk, database size and connections over time, per client, server and cluster. Recorded every 5 minutes while the dashboard runs, kept 30 days.">
    <RangeSwitch v-model="hours" />
  </PageHeader>

  <section class="mb-8" data-subsection="Clients">
    <ClientUsageTable :hours="hours" />
  </section>

  <section v-for="g in serverGroups" :key="g.kind" class="mb-8 space-y-4">
    <h2 class="text-sm font-semibold">{{ g.title }}</h2>
    <Card v-if="g.rows.length > 1">
      <h3 class="mb-3 text-xs font-semibold">Requests across all {{ g.title.toLowerCase() }}</h3>
      <RequestUsage :hours="hours" :server-kind="g.kind" compact />
    </Card>
    <Card v-for="s in g.rows" :key="s.id" :data-subsection="s.name">
      <RouterLink :to="`/servers/${s.id}`" class="mb-3 inline-block font-medium hover:underline">{{ s.name }}</RouterLink>
      <ServerUsage :server-id="s.id" :name="s.name" :hours="hours" />
      <h3 class="mt-6 mb-3 border-t border-border pt-4 text-xs font-semibold">Requests</h3>
      <RequestUsage :hours="hours" :server-id="s.id" compact />
    </Card>
  </section>

  <section class="space-y-4">
    <h2 class="text-sm font-semibold">Database clusters</h2>
    <Card v-for="c in resources.data.value?.clusters ?? []" :key="c.id" :data-subsection="c.name">
      <RouterLink to="/clusters" class="mb-3 inline-block font-medium hover:underline">{{ c.name }}</RouterLink>
      <ClusterUsage :cluster-id="c.id" :name="c.name" :hours="hours" />
      <h3 class="mt-6 mb-3 border-t border-border pt-4 text-xs font-semibold">Requests <span class="font-normal text-fg-muted">to the clients whose database is on {{ c.name }}</span></h3>
      <RequestUsage :hours="hours" :cluster-id="c.id" compact />
    </Card>
  </section>

  <section class="mt-8 space-y-4">
    <h2 class="text-sm font-semibold">Requests across all servers</h2>
    <Card>
      <RequestUsage :hours="hours" />
    </Card>
  </section>
</template>
