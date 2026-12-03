<script setup lang="ts">
// A client still running on pm2 (found from DNS, nginx and pm2, not deployed by the dashboard): where it runs, its
// pm2 apps, and its error history.
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'
import ErrorHistory from '@/components/ErrorHistory.vue'

const props = defineProps<{codename: string}>()
const q = useQuery({queryKey: ['dns.discovery'], queryFn: () => trpc.dns.discovery.query({fresh: false})})
const managed = useQuery({queryKey: ['deployments.list'], queryFn: () => trpc.deployments.list.query()})
const client = computed(() => q.data.value?.result?.clients.find((c) => c.codename === props.codename) ?? null)
const serverName = computed(() => new Map((q.data.value?.servers ?? []).map((s) => [s.id, s.name])))
const deployed = computed(() => managed.data.value?.find((m) => m.codename === props.codename) ?? null)
/** Each pm2 app once, with the server it's on (several hostnames usually share one backend). */
const apps = computed(() => {
  const seen = new Map<string, {serverId: string; pm2: NonNullable<NonNullable<typeof client.value>['hostnames'][number]['pm2']>; live: boolean; hostnames: string[]}>()
  for (const h of client.value?.hostnames ?? []) {
    if (!h.pm2 || !h.serverId) continue
    const key = `${h.serverId}:${h.pm2.name}`
    const cur = seen.get(key)
    if (cur) cur.hostnames.push(h.hostname)
    else seen.set(key, {serverId: h.serverId, pm2: h.pm2, live: h.live, hostnames: [h.hostname]})
  }
  return [...seen.values()]
})
</script>

<template>
  <PageHeader :title="codename" description="Running on pm2, found from DNS, nginx and pm2 on the servers. Nothing here changes it.">
    <RouterLink v-if="deployed" :to="{name: 'client', params: {codename}}" class="text-sm underline">Open its dashboard deployment</RouterLink>
  </PageHeader>

  <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
  <p v-else-if="q.isLoading.value" class="text-sm text-fg-muted">Loading…</p>
  <Card v-else-if="!client" flush>
    <Empty title="Not found on the servers" :body="`No DNS record or nginx site for ${codename} right now. Its past errors are below.`" />
  </Card>

  <div v-else class="mb-6 grid gap-4 md:grid-cols-2">
    <Card title="pm2 apps" flush>
      <p v-if="!apps.length" class="px-4 py-3 text-sm text-fg-muted">No pm2 app serves this client's hostnames.</p>
      <ul class="divide-y divide-border">
        <li v-for="a in apps" :key="a.serverId + a.pm2.name" class="px-4 py-2.5 text-sm" :class="a.live ? '' : 'opacity-60'">
          <div class="flex flex-wrap items-center gap-2">
            <Badge :tone="a.pm2.status === 'online' ? 'ok' : a.live ? 'bad' : 'neutral'">{{ a.pm2.status }}</Badge>
            <span class="font-medium">{{ a.pm2.name }}</span>
            <RouterLink :to="`/servers/${a.serverId}`" class="text-xs text-fg-muted hover:underline">{{ serverName.get(a.serverId) }}</RouterLink>
            <span v-if="!a.live" class="text-xs text-fg-muted">old copy, no traffic</span>
          </div>
          <p class="mt-0.5 text-xs text-fg-muted">
            {{ bytes(a.pm2.memoryBytes) }} memory · {{ a.pm2.restarts }} restarts in all<template v-if="a.pm2.nodeVersion"> · node {{ a.pm2.nodeVersion }}</template>
          </p>
          <p class="mt-0.5 truncate font-mono text-xs text-fg-muted">{{ a.hostnames.join(', ') }}</p>
        </li>
      </ul>
    </Card>
    <Card title="Hostnames" flush>
      <ul class="divide-y divide-border">
        <li v-for="h in client.hostnames" :key="h.hostname + h.serverId" class="flex flex-wrap items-center gap-2 px-4 py-2 text-sm" :class="h.live ? '' : 'opacity-60'">
          <span class="font-mono text-xs">{{ h.hostname }}</span>
          <span class="text-xs text-fg-muted">{{ h.componentKey ?? 'unknown component' }}</span>
          <span class="ml-auto text-xs text-fg-muted">{{ h.serverId ? serverName.get(h.serverId) : '—' }}</span>
          <p v-for="i in h.issues" :key="i" class="w-full text-xs text-warn">{{ i }}</p>
        </li>
      </ul>
    </Card>
  </div>

  <section>
    <h2 class="mb-2 text-sm font-semibold">Errors and crashes</h2>
    <ErrorHistory :client="codename" />
  </section>
</template>
