<script setup lang="ts">
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Button from '@/components/ui/Button.vue'

const overview = useQuery({queryKey: ['overview'], queryFn: () => trpc.overview.query(), refetchInterval: 15_000})
const zones = useQuery({queryKey: ['dns.zones'], queryFn: () => trpc.dns.zones.query()})
const firing = useQuery({queryKey: ['alerts.firing'], queryFn: () => trpc.alerts.firing.query(), refetchInterval: 30_000})

const o = computed(() => overview.data.value)
const tiles = computed(() => [
  {label: 'Servers', value: o.value?.servers, sub: o.value ? `${o.value.online} online` : ''},
  {label: 'pm2 processes', value: o.value?.pm2Processes, sub: o.value?.pm2Unhealthy ? `${o.value.pm2Unhealthy} not online` : 'all online'},
  {label: 'DB clusters', value: o.value?.clusters, sub: ''},
])

// First-run checklist: Phase 1 needs a provider, the base zone, servers with agents, and clusters.
const steps = computed(() => [
  {done: (zones.data.value ?? []).some((z) => z.role === 'base'), label: 'Add a DigitalOcean account and the varion.one zone', to: '/settings/providers'},
  {done: (o.value?.servers ?? 0) > 0, label: 'Register your servers', to: '/servers'},
  {done: (o.value?.servers ?? 0) > 0 && o.value?.neverConnected === 0, label: 'Install the agent on each server', to: '/servers'},
  {done: (o.value?.clusters ?? 0) > 0, label: 'Add the DB clusters (Realm 1, Realm 2)', to: '/clusters'},
])
const setupDone = computed(() => steps.value.every((s) => s.done))
</script>

<template>
  <PageHeader title="Overview" description="Every server and what it runs, read live from the agents." />

  <div v-if="firing.data.value?.length" class="mb-6 rounded-lg border border-bad/40 bg-bad/8 p-4">
    <p class="mb-2 text-sm font-medium text-bad">{{ firing.data.value.length }} ongoing alert{{ firing.data.value.length === 1 ? '' : 's' }}</p>
    <ul class="space-y-1 text-sm">
      <li v-for="a in firing.data.value" :key="a.id">
        <RouterLink v-if="a.link" :to="a.link" class="hover:underline">{{ a.title }}</RouterLink>
        <span v-else>{{ a.title }}</span>
        <span class="text-xs text-fg-muted"> · since {{ new Date(a.startedAt).toLocaleString() }}</span>
      </li>
    </ul>
    <RouterLink :to="{name: 'settings', params: {tab: 'alerts'}}" class="mt-2 inline-block text-xs text-fg-muted hover:underline">All alerts</RouterLink>
  </div>

  <div class="mb-6 grid grid-cols-3 gap-4">
    <div v-for="t in tiles" :key="t.label" class="rounded-lg border border-border bg-panel p-4">
      <p class="text-xs text-fg-muted">{{ t.label }}</p>
      <p class="tabular mt-1 text-2xl font-semibold">{{ t.value ?? '—' }}</p>
      <p class="mt-0.5 text-xs text-fg-muted">{{ t.sub }}</p>
    </div>
  </div>

  <Card v-if="overview.data.value && zones.data.value && !setupDone" title="Get started" description="Phase 1 is read-only: nothing on your servers or DNS changes.">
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
  <Card v-else-if="setupDone" title="Clients" description="The client list is built from DNS, nginx and pm2.">
    <RouterLink to="/clients"><Button variant="secondary">Open the client list</Button></RouterLink>
  </Card>
</template>
