<script setup lang="ts">
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Empty from '@/components/ui/Empty.vue'

const log = useQuery({queryKey: ['audit'], queryFn: () => trpc.audit.query({limit: 200})})
const when = (d: string | Date) => new Date(d).toLocaleString()
</script>

<template>
  <PageHeader title="Audit log" description="Every change made through the dashboard. Secret values are never recorded." />
  <Card flush>
    <Empty v-if="log.data.value?.length === 0" title="Nothing yet" />
    <table v-else class="w-full text-sm">
      <thead class="border-b border-border text-left text-xs text-fg-muted">
        <tr>
          <th class="px-4 py-2 font-medium">When</th>
          <th class="px-4 py-2 font-medium">Who</th>
          <th class="px-4 py-2 font-medium">Action</th>
          <th class="px-4 py-2 font-medium">Details</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="e in log.data.value" :key="e.id" class="border-b border-border align-top last:border-0">
          <td class="px-4 py-2 whitespace-nowrap text-fg-muted">{{ when(e.at) }}</td>
          <td class="px-4 py-2">{{ e.actorLabel }}</td>
          <td class="px-4 py-2 font-mono text-xs">{{ e.action }}</td>
          <td class="px-4 py-2 font-mono text-xs text-fg-muted">{{ e.details ? JSON.stringify(e.details) : '' }}</td>
        </tr>
      </tbody>
    </table>
  </Card>
</template>
