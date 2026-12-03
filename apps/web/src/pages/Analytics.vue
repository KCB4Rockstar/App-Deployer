<script setup lang="ts">
// Usage over time for every server and database cluster. The Overview has what's happening now; this has the trend.
import {ref} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import RangeSwitch from '@/components/RangeSwitch.vue'
import ServerUsage from '@/components/ServerUsage.vue'
import ClusterUsage from '@/components/ClusterUsage.vue'
import RequestUsage from '@/components/RequestUsage.vue'

const hours = ref<6 | 24 | 168 | 720>(24)
const requestServer = ref('')
const resources = useQuery({queryKey: ['metrics.resources'], queryFn: () => trpc.metrics.resources.query()})
</script>

<template>
  <PageHeader title="Analytics" description="Requests, memory, disk, database size and connections over time. Recorded every 5 minutes while the dashboard runs, kept 30 days.">
    <RangeSwitch v-model="hours" />
  </PageHeader>

  <section class="mb-8 space-y-4">
    <div class="flex items-center justify-between gap-3">
      <h2 class="text-sm font-semibold">Requests</h2>
      <select v-model="requestServer" class="h-8 rounded-md border border-border bg-panel px-2 text-xs" aria-label="Server">
        <option value="">All servers</option>
        <option v-for="s in resources.data.value?.servers ?? []" :key="s.id" :value="s.id">{{ s.name }}</option>
      </select>
    </div>
    <Card>
      <RequestUsage :hours="hours" :server-id="requestServer || undefined" />
    </Card>
  </section>

  <section class="mb-8 space-y-4">
    <h2 class="text-sm font-semibold">Servers</h2>
    <Card v-for="s in resources.data.value?.servers ?? []" :key="s.id">
      <RouterLink :to="`/servers/${s.id}`" class="mb-3 inline-block font-medium hover:underline">{{ s.name }}</RouterLink>
      <ServerUsage :server-id="s.id" :name="s.name" :hours="hours" />
    </Card>
  </section>

  <section class="space-y-4">
    <h2 class="text-sm font-semibold">Database clusters</h2>
    <Card v-for="c in resources.data.value?.clusters ?? []" :key="c.id">
      <RouterLink to="/clusters" class="mb-3 inline-block font-medium hover:underline">{{ c.name }}</RouterLink>
      <ClusterUsage :cluster-id="c.id" :name="c.name" :hours="hours" />
    </Card>
  </section>
</template>
