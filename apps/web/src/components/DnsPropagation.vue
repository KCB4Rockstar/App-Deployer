<script setup lang="ts">
// Which address each public DNS resolver gives for the client's names, against the zone's own answer. After a move or
// a migration, people whose resolver still has the old address cached see the site as down until it expires.
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {RefreshCw} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, duration} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Button from '@/components/ui/Button.vue'

const props = defineProps<{deploymentId: string}>()
const q = useQuery({
  queryKey: computed(() => ['deployments.dns', props.deploymentId]),
  queryFn: () => trpc.deployments.dns.query({id: props.deploymentId}),
  // Keep watching while some resolver still has an old answer.
  refetchInterval: (query) => (query.state.data?.hosts.some((h) => h.resolvers.some((r) => r.matches === false)) ? 30_000 : false),
})
const stale = computed(() => q.data.value?.hosts.filter((h) => h.resolvers.some((r) => r.matches === false)) ?? [])
const ttlText = (s: number) => (s < 60 ? `${s}s` : duration(s))
const cell = (r: {ips: string[]; error: string | null}) => r.error ?? r.ips.join(', ')
</script>

<template>
  <Card
    title="DNS"
    description="What public DNS resolvers answer for this deployment's addresses, next to the zone's own answer. A resolver keeps an old address until its cached copy expires (the time shown), so after a move the site can be up for some people and down for others."
    flush
    scroll
  >
    <template #actions>
      <Button size="sm" variant="secondary" :loading="q.isFetching.value" @click="q.refetch()"><RefreshCw class="size-3.5" />Check again</Button>
    </template>
    <p v-if="q.error.value" class="px-4 py-3 text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <p v-else-if="q.isLoading.value" class="px-4 py-3 text-sm text-fg-muted">Asking the resolvers…</p>
    <template v-else-if="q.data.value">
      <p v-if="stale.length" class="mx-4 mt-3 rounded-md border border-warn/40 bg-warn/8 p-2 text-xs">
        Some resolvers still give an old address for {{ stale.map((h) => h.hostname).join(', ') }}. People using them see the site as down until
        it expires. On your own computer, <span class="font-mono">ipconfig /flushdns</span> (Windows) clears its own copy; your provider's copy
        expires on its own.
      </p>
      <table class="mt-1 w-full text-sm">
        <thead class="border-b border-border text-left text-xs text-fg-muted">
          <tr>
            <th class="px-4 py-2 font-medium">Address</th>
            <th class="px-4 py-2 font-medium" title="The zone's own name server: what everyone gets once their cache expires">Zone's answer</th>
            <th v-for="r in q.data.value.resolvers" :key="r.key" class="px-3 py-2 font-medium">{{ r.name }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="h in q.data.value.hosts" :key="h.hostname" class="border-b border-border align-top last:border-0">
            <td class="px-4 py-2 font-mono text-xs">{{ h.hostname }}</td>
            <td class="px-4 py-2 font-mono text-xs" :title="h.authoritative.server ?? ''">
              <span :class="h.authoritative.error && 'text-bad'">{{ cell(h.authoritative) }}</span>
              <span v-if="h.authoritative.ttl !== null" class="block font-sans text-fg-muted">TTL {{ h.authoritative.ttl }}s</span>
            </td>
            <td v-for="r in h.resolvers" :key="r.key" class="px-3 py-2 font-mono text-xs">
              <span :class="r.matches === false ? 'text-warn' : r.matches ? 'text-ok' : 'text-fg-muted'">{{ cell(r) }}</span>
              <span v-if="r.matches === false && r.ttl !== null" class="block font-sans text-fg-muted">old; expires in {{ ttlText(r.ttl) }}</span>
            </td>
          </tr>
        </tbody>
      </table>
      <p class="px-4 py-2 text-xs text-fg-muted">
        Checked {{ ago(q.data.value.checkedAt) }}.
        <template v-if="q.data.value.server?.ip">{{ q.data.value.server.name }} is {{ q.data.value.server.ip }}. </template>
        "This dashboard's network" is the resolver of the machine the dashboard runs on.
      </p>
    </template>
  </Card>
</template>
