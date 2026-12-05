<script setup lang="ts">
// Every client on a server, the dashboard's (containers) and pm2's, with the memory, disk and database each takes.
// Each row is also an entry in the page's "On this page" rail that opens the client's page.
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'

const props = defineProps<{
  serverId: string
  /** Found clients each pm2 app serves (from the Clients page's discovery), for linking pm2 apps to a client page. */
  pm2Clients: Map<string, string[]>
}>()
const q = useQuery({
  queryKey: computed(() => ['servers.clients', props.serverId]),
  queryFn: () => trpc.servers.clients.query({id: props.serverId}),
  refetchInterval: 60_000,
})

type Row = NonNullable<typeof q.data.value>['rows'][number]
/** Where a row's client page is: the dashboard's client, or the found client a pm2 app serves. */
function linkOf(r: Row) {
  if (r.codename) return `/clients/${r.codename}`
  const found = r.pm2Name ? props.pm2Clients.get(r.pm2Name) : undefined
  return found?.length === 1 ? `/clients/found/${found[0]}` : null
}
const rows = computed(() =>
  [...(q.data.value?.rows ?? [])].sort((a, b) => (a.codename ?? a.displayName).localeCompare(b.codename ?? b.displayName) || a.kind.localeCompare(b.kind)),
)
const total = (k: 'memoryBytes' | 'diskBytes' | 'databaseBytes') => {
  const xs = rows.value.map((r) => r[k]).filter((n): n is number => typeof n === 'number')
  return xs.length ? xs.reduce((a, b) => a + b, 0) : null
}
const tone = (s: string) => (/^(healthy|online)/.test(s) ? 'ok' : /failed|errored|stopped|degraded/.test(s) ? 'bad' : 'neutral') as 'ok' | 'bad' | 'neutral'
</script>

<template>
  <Card
    title="Clients"
    :description="
      q.data.value && !q.data.value.reported
        ? 'Memory of containers and disk show once the agent is on 0.17.0 or later. Database sizes come from the databases themselves.'
        : `What each takes: memory now, its own files on disk (measured hourly${q.data.value?.measuredAt ? `, last ${ago(q.data.value.measuredAt)}` : ''}), and its database.`
    "
    flush
    scroll
  >
    <p v-if="q.error.value" class="px-4 py-3 text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <p v-else-if="q.isLoading.value" class="px-4 py-3 text-sm text-fg-muted">Loading…</p>
    <p v-else-if="!rows.length" class="px-4 py-3 text-sm text-fg-muted">No clients on this server.</p>
    <table v-else class="w-full text-sm">
      <thead class="border-b border-border text-left text-xs text-fg-muted">
        <tr>
          <th class="px-4 py-2 font-medium">Client</th>
          <th class="px-4 py-2 font-medium">Runs as</th>
          <th class="px-4 py-2 font-medium">Status</th>
          <th class="px-4 py-2 text-right font-medium">Memory</th>
          <th class="px-4 py-2 text-right font-medium">Disk</th>
          <th class="px-4 py-2 text-right font-medium">Database</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="r in rows"
          :key="`${r.kind}:${r.pm2Name ?? r.codename}`"
          class="border-b border-border last:border-0"
          :data-subsection="r.codename ?? r.displayName"
          :data-subsection-href="linkOf(r) ?? undefined"
        >
          <td class="px-4 py-2 font-medium">
            <RouterLink v-if="linkOf(r)" :to="linkOf(r)!" class="hover:underline">{{ r.codename ?? r.displayName }}</RouterLink>
            <template v-else>{{ r.displayName }}</template>
            <span v-if="r.codename && r.displayName !== r.codename && r.kind === 'containers'" class="ml-1 text-xs font-normal text-fg-muted">{{ r.displayName }}</span>
          </td>
          <td class="px-4 py-2 whitespace-nowrap">
            <Badge :tone="r.kind === 'containers' ? 'ok' : 'neutral'">{{ r.kind === 'containers' ? 'containers' : `pm2 ${r.pm2Name}` }}</Badge>
            <Badge v-if="r.windows" class="ml-1">Windows</Badge>
          </td>
          <td class="px-4 py-2"><Badge :tone="tone(r.status)">{{ r.status }}</Badge></td>
          <td class="tabular px-4 py-2 text-right">{{ bytes(r.memoryBytes) }}</td>
          <td class="tabular px-4 py-2 text-right" :title="r.note ?? ''">{{ bytes(r.diskBytes) }}</td>
          <td class="tabular px-4 py-2 text-right">{{ bytes(r.databaseBytes) }}</td>
        </tr>
      </tbody>
      <tfoot class="border-t border-border text-xs text-fg-muted">
        <tr>
          <td class="px-4 py-2 font-medium" colspan="3">All {{ rows.length }}</td>
          <td class="tabular px-4 py-2 text-right">{{ bytes(total('memoryBytes')) }}</td>
          <td class="tabular px-4 py-2 text-right">{{ bytes(total('diskBytes')) }}</td>
          <td class="tabular px-4 py-2 text-right">{{ bytes(total('databaseBytes')) }}</td>
        </tr>
      </tfoot>
    </table>
  </Card>
</template>
