<script setup lang="ts">
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import OsIcon from '@/components/OsIcon.vue'
import AgentStatus from '@/components/AgentStatus.vue'
import Card from '@/components/ui/Card.vue'
import Button from '@/components/ui/Button.vue'
import Donut from '@/components/ui/Donut.vue'

const fleet = useQuery({queryKey: ['fleet.get'], queryFn: () => trpc.fleet.get.query(), refetchInterval: 30_000})
const overview = useQuery({queryKey: ['overview'], queryFn: () => trpc.overview.query(), refetchInterval: 60_000})
const zones = useQuery({queryKey: ['dns.zones'], queryFn: () => trpc.dns.zones.query()})
const firing = useQuery({queryKey: ['alerts.firing'], queryFn: () => trpc.alerts.firing.query(), refetchInterval: 30_000})

const o = computed(() => overview.data.value)
// First-run checklist: a provider, the base zone, servers with agents, and clusters.
const steps = computed(() => [
  {done: (zones.data.value ?? []).some((z) => z.role === 'base'), label: 'Add a DigitalOcean account and the varion.one zone', to: '/settings/providers'},
  {done: (o.value?.servers ?? 0) > 0, label: 'Register your servers', to: '/servers'},
  {done: (o.value?.servers ?? 0) > 0 && o.value?.neverConnected === 0, label: 'Install the agent on each server', to: '/servers'},
  {done: (o.value?.clusters ?? 0) > 0, label: 'Add the DB clusters', to: '/clusters'},
])
const setupDone = computed(() => steps.value.every((s) => s.done))

const count = (v: number) => String(v)
// Cloud servers and local servers (at client sites) are shown apart.
const serverGroups = computed(() => {
  const all = fleet.data.value?.servers ?? []
  return [
    {kind: 'droplet', title: 'Cloud servers', rows: all.filter((s) => s.kind !== 'local')},
    {kind: 'local', title: 'Local servers', rows: all.filter((s) => s.kind === 'local')},
  ].filter((g) => g.rows.length)
})
const TONE = {bad: 'border-bad/40 bg-bad/8 text-bad', warn: 'border-warn/40 bg-warn/8 text-warn', neutral: 'border-border bg-muted text-fg-muted'}
</script>

<template>
  <PageHeader title="Overview" description="Every server and database cluster as they are now, read live from the agents and the clusters." />

  <div v-if="firing.data.value?.length" class="mb-6 rounded-lg border border-bad/40 bg-bad/8 p-4">
    <p class="mb-2 text-sm font-medium text-bad">{{ firing.data.value.length }} ongoing alert{{ firing.data.value.length === 1 ? '' : 's' }}</p>
    <ul class="space-y-1 text-sm">
      <li v-for="a in firing.data.value" :key="a.id">
        <RouterLink v-if="a.link" :to="a.link" class="hover:underline">{{ a.title }}</RouterLink>
        <span v-else>{{ a.title }}</span>
        <span class="text-xs text-fg-muted"> · since {{ new Date(a.startedAt).toLocaleString() }}</span>
      </li>
    </ul>
    <RouterLink to="/alerts" class="mt-2 inline-block text-xs text-fg-muted hover:underline">All alerts</RouterLink>
  </div>

  <Card v-if="overview.data.value && zones.data.value && !setupDone" title="Get started" class="mb-6">
    <ol class="space-y-2">
      <li v-for="(s, i) in steps" :key="i" class="flex items-center justify-between gap-4">
        <span :class="['flex items-center gap-2 text-sm', s.done && 'text-fg-muted line-through']">
          <span :class="['flex size-5 items-center justify-center rounded-full text-xs', s.done ? 'bg-ok/15 text-ok' : 'bg-muted']">{{ i + 1 }}</span>
          {{ s.label }}
        </span>
        <RouterLink v-if="!s.done" :to="s.to"><Button size="sm" variant="secondary">Open</Button></RouterLink>
      </li>
    </ol>
  </Card>

  <section v-if="fleet.data.value && !fleet.data.value.servers.length" class="mb-8">
    <h2 class="mb-3 text-sm font-semibold">Servers</h2>
    <p class="text-sm text-fg-muted">No servers yet. <RouterLink to="/servers" class="underline">Register one</RouterLink>.</p>
  </section>
  <section v-for="g in serverGroups" :key="g.kind" class="mb-8">
    <h2 class="mb-3 text-sm font-semibold">{{ g.title }} <span class="tabular font-normal text-fg-muted">{{ g.rows.length }}</span></h2>
    <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      <div v-for="s in g.rows" :key="s.id" class="space-y-3 rounded-lg border border-border bg-panel p-4">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <RouterLink :to="`/servers/${s.id}`" class="inline-flex items-center gap-2 font-medium hover:underline"><OsIcon :os="s.os" :wsl="s.wsl" />{{ s.name }}</RouterLink>
            <p class="text-xs text-fg-muted">
              <span v-if="s.kind === 'local'">{{ s.location ?? 'local' }}<template v-if="s.wsl"> · Windows</template></span>
              <span v-else class="font-mono">{{ s.publicIp ?? 'no IP yet' }}</span> ·
              <RouterLink :to="{path: '/clients'}" class="hover:underline">
                {{ s.clients }} client{{ s.clients === 1 ? '' : 's' }}<template v-if="s.onPm2"> ({{ s.onPm2 }} on pm2)</template>
              </RouterLink>
            </p>
          </div>
          <AgentStatus :status="s.status" />
        </div>

        <div class="flex flex-wrap gap-1.5">
          <RouterLink v-for="(t, i) in s.todo" :key="i" :to="t.to" :class="['rounded-md border px-2 py-0.5 text-xs hover:underline', TONE[t.tone]]">{{ t.label }}</RouterLink>
          <span v-if="!s.todo.length" class="text-xs text-fg-muted">Nothing to do</span>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <Donut v-if="s.now.memUsedBytes !== null && s.now.memTotalBytes" title="Memory" :used="s.now.memUsedBytes" :total="s.now.memTotalBytes" :format="bytes" />
          <p v-else class="text-xs text-fg-muted">Memory: not reported yet</p>
          <Donut v-if="s.now.diskUsedBytes !== null && s.now.diskTotalBytes" title="Disk" :used="s.now.diskUsedBytes" :total="s.now.diskTotalBytes" :format="bytes" />
          <p v-else class="text-xs text-fg-muted">Disk: not reported yet</p>
        </div>
      </div>
    </div>
  </section>

  <section>
    <h2 class="mb-3 text-sm font-semibold">Database clusters</h2>
    <p v-if="fleet.data.value && !fleet.data.value.clusters.length" class="text-sm text-fg-muted">No clusters yet. <RouterLink to="/clusters" class="underline">Add one</RouterLink>.</p>
    <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      <div v-for="c in fleet.data.value?.clusters ?? []" :key="c.id" class="space-y-3 rounded-lg border border-border bg-panel p-4">
        <div>
          <RouterLink to="/clusters" class="font-medium hover:underline">{{ c.name }}</RouterLink>
          <p class="text-xs text-fg-muted">
            <template v-if="c.now">{{ c.now.databases }} database{{ c.now.databases === 1 ? '' : 's' }} · </template>
            {{ c.clients }} on the dashboard
          </p>
        </div>
        <p v-if="c.error" class="text-xs text-bad">Couldn't read the cluster: {{ c.error }}</p>
        <div v-else-if="c.now" class="grid grid-cols-2 gap-3">
          <Donut v-if="c.storageBytes" title="Size" :used="c.now.sizeBytes" :total="c.storageBytes" :format="bytes" />
          <div v-else class="text-xs">
            <p class="text-fg-muted">Size</p>
            <p class="tabular">{{ bytes(c.now.sizeBytes) }}</p>
            <p class="text-fg-muted">storage size unknown</p>
          </div>
          <Donut title="Connections" :used="c.now.connections" :total="c.now.maxConnections" :format="count" rest-label="available" />
        </div>
      </div>
    </div>
  </section>
</template>
