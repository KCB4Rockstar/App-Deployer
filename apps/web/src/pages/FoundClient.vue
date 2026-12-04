<script setup lang="ts">
// A client still running on pm2 (found from DNS, nginx and pm2, not deployed by the dashboard): where it runs, its
// pm2 apps, and its error history.
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import {ArrowRightLeft, ScrollText} from 'lucide-vue-next'
import {openLog} from '@/lib/logs'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'
import ErrorHistory from '@/components/ErrorHistory.vue'
import RequestUsage from '@/components/RequestUsage.vue'

const props = defineProps<{codename: string}>()
const q = useQuery({queryKey: ['dns.discovery'], queryFn: () => trpc.dns.discovery.query({fresh: false})})
const managed = useQuery({queryKey: ['deployments.list'], queryFn: () => trpc.deployments.list.query()})
const client = computed(() => q.data.value?.result?.clients.find((c) => c.codename === props.codename) ?? null)
const serverName = computed(() => new Map((q.data.value?.servers ?? []).map((s) => [s.id, s.name])))
const migrations = useQuery({queryKey: ['migrations.overview'], queryFn: () => trpc.migrations.overview.query()})
const STAGE: Record<string, {label: string; tone: 'ok' | 'warn' | 'neutral'}> = {
  review: {label: 'migration: settings review', tone: 'warn'},
  staging: {label: 'migration: testing on staging', tone: 'warn'},
  verified: {label: 'migration: verified, ready to switch', tone: 'warn'},
  live: {label: 'migrated', tone: 'ok'},
}
/** The app as the Migrations page sees it: whether it can be migrated, and its migration if one was started. */
const migrationOf = (serverId: string, pm2Name: string) => {
  const s = migrations.data.value?.sources.find((x) => x.id === serverId)
  const a = s?.apps.find((x) => x.pm2Name === pm2Name)
  if (!s || !a) return null
  const blocked = s.notReady ?? (!a.apiHost ? 'No nginx site sends traffic to this app, so its address is unknown.' : !migrations.data.value!.targets.length ? 'No server is ready to receive clients yet.' : null)
  return {migration: a.migration, blocked}
}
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
            <button
              type="button"
              class="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs hover:bg-muted"
              title="Open the live log in its own window"
              @click="openLog({serverId: a.serverId, pm2Name: a.pm2.name})"
            >
              <ScrollText class="size-3" />Log
            </button>
            <template v-if="a.live && migrationOf(a.serverId, a.pm2.name)">
              <RouterLink v-if="migrationOf(a.serverId, a.pm2.name)!.migration" :to="`/clients/${migrationOf(a.serverId, a.pm2.name)!.migration!.codename}`" class="ml-auto">
                <Badge :tone="STAGE[migrationOf(a.serverId, a.pm2.name)!.migration!.stage]!.tone">{{ STAGE[migrationOf(a.serverId, a.pm2.name)!.migration!.stage]!.label }}</Badge>
              </RouterLink>
              <span v-else-if="migrationOf(a.serverId, a.pm2.name)!.blocked" class="ml-auto text-xs text-fg-muted" :title="migrationOf(a.serverId, a.pm2.name)!.blocked!">can't migrate yet</span>
              <RouterLink
                v-else
                :to="{name: 'migrations', query: {server: a.serverId, app: a.pm2.name}}"
                class="ml-auto inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs hover:bg-muted"
              >
                <ArrowRightLeft class="size-3" />Migrate
              </RouterLink>
            </template>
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
    <h2 class="mb-1 text-sm font-semibold">Errors and crashes</h2>
    <p class="mb-3 text-xs text-fg-muted">Crashes and restarts of this client's pm2 apps, and the errors they log.</p>
    <ErrorHistory :client="codename" scroll />
  </section>

  <Card title="Requests" description="Last 24 hours, from the server's access log." class="mt-6">
    <RequestUsage :hours="24" :client="codename" compact />
  </Card>
</template>
