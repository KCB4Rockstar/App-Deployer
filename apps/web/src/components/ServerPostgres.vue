<script setup lang="ts">
// A server's own Postgres, read live through its agent: version, connections against the limit, every database with
// its size, owner and connections, which deployment uses it, and how many local backups it has. Read-only.
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {RefreshCw} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Donut from '@/components/ui/Donut.vue'

const props = defineProps<{serverId: string}>()
const q = useQuery({
  queryKey: computed(() => ['servers.postgres', props.serverId]),
  queryFn: () => trpc.servers.postgres.query({id: props.serverId}),
  refetchInterval: 60_000,
})
const pg = computed(() => q.data.value?.pg ?? null)
const totalSize = computed(() => (pg.value?.databases ?? []).reduce((n, d) => n + d.sizeBytes, 0))
const count = (v: number) => String(v)
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
</script>

<template>
  <Card
    title="Postgres"
    :description="pg ? `PostgreSQL ${pg.version} on port ${pg.port}. Every deployment's database on this server is here. Read live by the agent, as the postgres user.` : 'This server\'s own Postgres, where its deployments keep their databases.'"
    flush
  >
    <template #actions>
      <Button size="sm" variant="ghost" :loading="q.isFetching.value" title="Read it again now" @click="q.refetch()"><RefreshCw class="size-3.5" /></Button>
    </template>
    <p v-if="q.error.value" class="px-4 py-3 text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <template v-else-if="q.data.value">
      <p v-if="q.data.value.blocked" class="px-4 py-3 text-sm text-fg-muted">{{ q.data.value.blocked }}</p>
      <p v-else-if="q.data.value.error" class="px-4 py-3 text-sm text-bad">Couldn't read it: {{ q.data.value.error }}</p>
      <template v-else-if="pg">
        <div class="grid gap-4 border-b border-border px-4 py-3 sm:grid-cols-3">
          <Donut title="Connections" :used="pg.connections.used" :total="pg.connections.usable" :format="count" rest-label="available" />
          <div class="text-sm">
            <p class="text-xs text-fg-muted">Busy now</p>
            <p class="tabular">{{ pg.connections.active }} of {{ pg.connections.used }} open</p>
            <p class="mt-2 text-xs text-fg-muted">Limit</p>
            <p class="tabular" :title="`max_connections is ${pg.connections.max}; the rest are kept for the postgres user`">{{ pg.connections.usable }} for apps</p>
          </div>
          <div class="text-sm">
            <p class="text-xs text-fg-muted">Databases</p>
            <p class="tabular">{{ pg.databases.length }} · {{ bytes(totalSize) }}</p>
            <p class="mt-2 text-xs text-fg-muted">Slow queries</p>
            <p>
              <Badge :tone="pg.statements ? 'ok' : 'neutral'" :title="pg.statements ? 'pg_stat_statements is installed' : 'Install pg_stat_statements to also catch slow queries that finish within the minute'">
                {{ pg.statements ? 'running + finished' : 'running only' }}
              </Badge>
            </p>
          </div>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="text-left text-xs text-fg-muted">
              <tr>
                <th class="px-4 py-2 font-medium">Database</th>
                <th class="px-4 py-2 font-medium">Used by</th>
                <th class="px-4 py-2 font-medium">Owner</th>
                <th class="px-4 py-2 text-right font-medium">Size</th>
                <th class="px-4 py-2 text-right font-medium">Connections</th>
                <th class="px-4 py-2 font-medium">Backups here</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border">
              <tr v-for="d in pg.databases" :key="d.name">
                <td class="px-4 py-2 font-mono text-xs">{{ d.name }}</td>
                <td class="px-4 py-2">
                  <RouterLink v-if="d.deployment" :to="`/deployments/${d.deployment.codename}`" class="hover:underline">{{ d.deployment.codename }}</RouterLink>
                  <span v-if="d.deployment" class="ml-1 text-xs text-fg-muted">{{ d.deployment.app }}</span>
                  <span v-else class="text-xs text-fg-muted">no deployment</span>
                </td>
                <td class="px-4 py-2 font-mono text-xs text-fg-muted">{{ d.owner }}</td>
                <td class="tabular px-4 py-2 text-right">{{ bytes(d.sizeBytes) }}</td>
                <td class="tabular px-4 py-2 text-right">{{ d.connections }}</td>
                <td class="px-4 py-2 text-xs text-fg-muted">{{ d.backups ? `${d.backups}, last ${ago(d.lastBackup)}` : 'none' }}</td>
              </tr>
              <tr v-if="!pg.databases.length">
                <td colspan="6" class="px-4 py-3 text-sm text-fg-muted">No databases yet.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="pg.running.length" class="border-t border-border px-4 py-3">
          <p class="mb-1 text-xs font-medium text-fg-muted">Running longer than 5 seconds now</p>
          <ul class="space-y-1">
            <li v-for="(r, i) in pg.running" :key="i" class="text-xs">
              <span class="tabular font-medium">{{ seconds(r.ms) }}</span>
              <span class="ml-2 font-mono text-fg-muted">{{ r.database }}</span>
              <span class="ml-2 font-mono break-all">{{ r.query }}</span>
            </li>
          </ul>
        </div>
      </template>
    </template>
    <p v-else class="px-4 py-3 text-sm text-fg-muted">Reading…</p>
  </Card>
</template>
