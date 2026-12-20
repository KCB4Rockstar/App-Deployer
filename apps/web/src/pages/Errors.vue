<script setup lang="ts">
// Backend error history across every client: crashes, restarts, logged errors and slow queries, with what each
// server can report.
import {computed, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import ErrorHistory from '@/components/ErrorHistory.vue'

const route = useRoute()
const router = useRouter()
const coverage = useQuery({queryKey: ['errors.coverage'], queryFn: () => trpc.errors.coverage.query(), refetchInterval: 60_000})

const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const client = ref(q('client'))
const server = ref(q('server'))
watch([client, server], () => router.replace({query: {...(client.value ? {client: client.value} : {}), ...(server.value ? {server: server.value} : {})}}))
const c = computed(() => coverage.data.value)
const behind = computed(() => c.value?.servers.filter((s) => !s.readsLogs && s.pm2Apps + s.containers > 0) ?? [])
</script>

<template>
  <PageHeader
    title="Errors"
    description="What went wrong in the deployments' backends: crashes and restarts, errors they logged (stack traces, database and syntax errors, unhandled rejections) and slow queries. The same problem repeating within an hour is one row with a count. Kept 30 days."
  />

  <Card v-if="c" title="What's collected" class="mb-6">
    <div class="grid gap-4 text-sm md:grid-cols-2">
      <div>
        <p class="mb-1 text-xs font-medium text-fg-muted">Servers</p>
        <ul class="space-y-1">
          <li v-for="s in c.servers" :key="s.id" class="flex flex-wrap items-center gap-2">
            <RouterLink :to="`/servers/${s.id}`" class="font-medium hover:underline">{{ s.name }}</RouterLink>
            <span class="text-xs text-fg-muted">{{ s.pm2Apps }} pm2 apps, {{ s.containers }} containers</span>
            <Badge :tone="s.readsLogs ? 'ok' : 'warn'" class="ml-auto">{{ s.readsLogs ? 'crashes + logged errors' : 'crashes and restarts only' }}</Badge>
          </li>
        </ul>
        <p v-if="behind.length" class="mt-2 text-xs text-fg-muted">
          Logged errors need agent {{ c.logsSince }} or later. {{ behind.map((s) => `${s.name} is on ${s.agentVersion ?? '?'}`).join(', ') }}. Update the agent from the server's page when it's safe to; the
          first read then brings in the last 64 KB of each backend's error log.
        </p>
      </div>
      <div>
        <p class="mb-1 text-xs font-medium text-fg-muted">Servers' Postgres (slow queries)</p>
        <ul class="space-y-1">
          <li v-for="s in c.servers" :key="s.id" class="flex flex-wrap items-center gap-2">
            <span class="font-medium">{{ s.name }}</span>
            <Badge v-if="!s.postgres" class="ml-auto" :title="`Needs a Postgres on the server and agent ${c.postgresSince} or later`">not read</Badge>
            <Badge v-else-if="s.postgres.error && !s.postgres.statements" tone="bad" class="ml-auto" :title="s.postgres.error">can't read</Badge>
            <Badge v-else :tone="s.postgres.statements ? 'ok' : 'neutral'" class="ml-auto">{{ s.postgres.statements ? 'running + finished queries' : 'running queries only' }}</Badge>
          </li>
        </ul>
        <p class="mt-2 text-xs text-fg-muted">
          Every minute, any query running longer than 5 seconds on a server's own Postgres is recorded (agent {{ c.postgresSince }} or later). Queries
          that finish in between are only seen where that Postgres has the pg_stat_statements extension (averaging over 1 second).
        </p>
      </div>
    </div>
  </Card>

  <div class="mb-3 flex flex-wrap items-center gap-2 text-xs">
    <select v-model="client" class="h-8 rounded-md border border-border bg-panel px-2" aria-label="Deployment">
      <option value="">All deployments</option>
      <option v-for="x in c?.clients ?? []" :key="x" :value="x">{{ x }}</option>
    </select>
    <select v-model="server" class="h-8 rounded-md border border-border bg-panel px-2" aria-label="Server">
      <option value="">All servers</option>
      <option v-for="s in c?.servers ?? []" :key="s.id" :value="s.id">{{ s.name }}</option>
    </select>
  </div>

  <ErrorHistory :client="client || undefined" :server-id="server || undefined" />
</template>
