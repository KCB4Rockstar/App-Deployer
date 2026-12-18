<script setup lang="ts">
import {computed, ref} from 'vue'
import {useQuery, useQueryClient} from '@tanstack/vue-query'
import {RefreshCw, AlertTriangle, Plus} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'
import SearchBox from '@/components/SearchBox.vue'
import {matches, useSearchParam} from '@/lib/search'
import NewClient from '@/components/NewClient.vue'
import NewAppDeployment from '@/components/NewAppDeployment.vue'

const qc = useQueryClient()
const fresh = ref(false)
const q = useQuery({
  queryKey: ['dns.discovery'],
  queryFn: async () => {
    const r = await trpc.dns.discovery.query({fresh: fresh.value})
    fresh.value = false
    return r
  },
})
function reload() {
  fresh.value = true
  qc.invalidateQueries({queryKey: ['dns.discovery']})
}

const search = useSearchParam()
const onlyIssues = ref(false)
/** null = every server. */
const serverFilter = ref<string | null>(null)
const data = computed(() => q.data.value)
const serverName = computed(() => new Map((data.value?.servers ?? []).map((s) => [s.id, s.name])))
const onServer = (id: string | null) => !serverFilter.value || id === serverFilter.value
const clients = computed(() =>
  (data.value?.result?.clients ?? []).filter(
    (c) =>
      matches(search.value, c.codename, ...c.hostnames.map((h) => h.hostname)) &&
      (!onlyIssues.value || c.hostnames.some((h) => h.issues.length)) &&
      [...c.serverIds, ...c.oldServerIds].some(onServer),
  ),
)
const strayNginx = computed(() => (data.value?.result?.nginxWithoutDns ?? []).filter((x) => onServer(x.serverId)))
const strayPm2 = computed(() => (data.value?.result?.pm2WithoutSite ?? []).filter((x) => onServer(x.serverId)))
const chip = (active: boolean) =>
  `rounded-md border px-2.5 py-1 text-xs ${active ? 'border-fg bg-fg text-bg' : 'border-border text-fg-muted hover:text-fg'}`
const issueCount = computed(
  () => (data.value?.result?.clients ?? []).filter((c) => c.hostnames.some((h) => h.issues.length)).length,
)

// Clients the dashboard deploys (as opposed to the pm2/nginx ones discovered below).
const managed = useQuery({queryKey: ['deployments.list'], queryFn: () => trpc.deployments.list.query(), refetchInterval: 30_000})
const newOpen = ref(false)
const newAppOpen = ref(false)
const errCounts = useQuery({queryKey: ['errors.byClient'], queryFn: () => trpc.errors.byClient.query(), refetchInterval: 60_000})
const errs = computed(() => errCounts.data.value ?? {})
const statusTone = (s: string) => (s === 'healthy' ? 'ok' : s === 'failed' ? 'bad' : s === 'stopped' ? 'neutral' : 'warn')

// The dashboard's clients, by server: a filter for one server, and a heading per server, each sorted by name.
type Managed = NonNullable<typeof managed.data.value>[number]
const NO_SERVER = '-'
/** null = every server. */
const managedServer = ref<string | null>(null)
const byName = (a: {name: string}, b: {name: string}) => a.name.localeCompare(b.name, undefined, {sensitivity: 'base', numeric: true})
const managedGroups = computed(() => {
  const groups = new Map<string, {id: string; name: string; rows: Managed[]}>()
  for (const m of managed.data.value ?? []) {
    const id = m.serverId ?? NO_SERVER
    const g = groups.get(id) ?? {id, name: m.serverName ?? 'No server', rows: []}
    g.rows.push(m)
    groups.set(id, g)
  }
  for (const g of groups.values()) g.rows.sort((a, b) => byName({name: a.displayName}, {name: b.displayName}))
  return [...groups.values()].sort(byName)
})
const matchesClient = (m: Managed) =>
  matches(search.value, m.displayName, m.codename, m.appName, m.serverName, m.status, m.clusterName, m.databaseName, ...m.components.map((c) => c.name))
// While searching, a server with no matching client is left out.
const shownGroups = computed(() =>
  managedGroups.value
    .filter((g) => !managedServer.value || g.id === managedServer.value)
    .map((g) => ({...g, rows: g.rows.filter(matchesClient)}))
    .filter((g) => g.rows.length),
)
/** Where a client's database is: its cluster, or the local machine's own Postgres. */
function dbPlace(m: Managed) {
  if (m.clusterName) return {place: m.clusterName, database: m.databaseName}
  if (m.serverKind === 'local' && m.databaseName) return {place: `${m.serverName ?? 'the machine'}'s own Postgres`, database: m.databaseName}
  return null
}
</script>

<template>
  <PageHeader title="Clients">
    <Button variant="secondary" @click="newAppOpen = true"><Plus class="size-4" />Deploy another app</Button>
    <Button @click="newOpen = true"><Plus class="size-4" />New client</Button>
  </PageHeader>
  <NewClient v-model:open="newOpen" />
  <NewAppDeployment v-model:open="newAppOpen" />
  <div class="mb-4"><SearchBox v-model="search" placeholder="Search clients, servers, apps, databases" /></div>

  <Card title="Deployed from the dashboard" class="mb-8" flush>
    <p v-if="managed.error.value" class="px-4 py-3 text-sm text-bad">{{ errorMessage(managed.error.value) }}</p>
    <p v-else-if="managed.data.value && !managed.data.value.length" class="px-4 py-3 text-sm text-fg-muted">None yet.</p>
    <template v-else-if="managed.data.value">
      <div class="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-2.5">
        <button type="button" :class="chip(!managedServer)" @click="managedServer = null">All servers</button>
        <button v-for="g in managedGroups" :key="g.id" type="button" :class="chip(managedServer === g.id)" @click="managedServer = g.id">
          {{ g.name }} <span class="opacity-70">{{ g.rows.length }}</span>
        </button>
        <span class="ml-auto text-xs text-fg-muted">{{ shownGroups.reduce((n, g) => n + g.rows.length, 0) }} of {{ managed.data.value.length }} clients</span>
      </div>
      <table class="w-full text-sm">
        <thead class="text-left text-xs text-fg-muted">
          <tr class="border-b border-border">
            <th class="px-4 py-2 font-medium">Client</th>
            <th class="px-4 py-2 font-medium">Status</th>
            <th class="px-4 py-2 font-medium">Components</th>
            <th class="px-4 py-2 font-medium">Server</th>
            <th class="px-4 py-2 font-medium">Database</th>
          </tr>
        </thead>
        <tbody v-for="(g, gi) in shownGroups" :key="g.id">
          <!-- Each server starts with a gap and a heading of its own, so where one server's clients end is plain. -->
          <tr v-if="gi > 0" aria-hidden="true"><td colspan="5" class="h-5 border-b border-border bg-bg p-0"></td></tr>
          <tr class="border-b border-border bg-muted" :data-subsection="g.name">
            <th colspan="5" class="px-4 py-2.5 text-left">
              <RouterLink v-if="g.id !== NO_SERVER" :to="{name: 'server', params: {id: g.id}}" class="text-base font-semibold hover:underline">{{ g.name }}</RouterLink>
              <span v-else class="text-base font-semibold">{{ g.name }}</span>
              <span class="ml-2 text-xs font-normal text-fg-muted">{{ g.rows.length }} {{ g.rows.length === 1 ? 'client' : 'clients' }}</span>
            </th>
          </tr>
          <tr
            v-for="m in g.rows"
            :key="m.id"
            class="border-b border-border hover:bg-muted/60"
            :data-subsection="m.vec ? m.displayName : `${m.displayName} · ${m.appName}`"
            data-subsection-level="3"
            :data-subsection-href="m.vec ? `/clients/${m.codename}` : `/clients/${m.codename}?app=${m.appKey}`"
          >
            <td class="px-4 py-2.5">
              <RouterLink :to="{name: 'client', params: {codename: m.codename}, query: m.vec ? {} : {app: m.appKey}}" class="font-medium hover:underline">{{ m.displayName }}</RouterLink>
              <span class="ml-2 font-mono text-xs text-fg-muted">{{ m.codename }}</span>
              <Badge v-if="!m.vec" class="ml-2">{{ m.appName }}</Badge>
            </td>
            <td class="px-4 py-2.5"><Badge :tone="statusTone(m.status)">{{ m.status }}</Badge></td>
            <td class="px-4 py-2.5 text-xs">
              <span v-for="c in m.components" :key="c.key" class="mr-3">{{ c.name }} <span class="font-mono text-fg-muted">{{ c.version ?? '—' }}</span></span>
            </td>
            <td class="px-4 py-2.5 text-xs">
              <RouterLink v-if="m.serverId" :to="{name: 'server', params: {id: m.serverId}}" class="hover:underline">{{ m.serverName }}</RouterLink>
              <span v-else class="text-fg-muted">—</span>
            </td>
            <td class="px-4 py-2.5 text-xs">
              <template v-if="dbPlace(m)">
                {{ dbPlace(m)!.place }}
                <div v-if="dbPlace(m)!.database" class="font-mono text-fg-muted">{{ dbPlace(m)!.database }}</div>
              </template>
              <span v-else class="text-fg-muted">—</span>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="!shownGroups.length" class="px-4 py-3 text-sm text-fg-muted">No client matches "{{ search }}".</p>
    </template>
  </Card>

  <PageHeader
    title="Found on servers"
    :description="data?.zone ? `Built from ${data.zone} DNS records, each server's nginx sites and pm2 processes. Nothing is changed.` : undefined"
  >
    <span v-if="data?.fetchedAt" class="text-xs text-fg-muted">DNS read {{ ago(data.fetchedAt) }}</span>
    <Button variant="secondary" :loading="q.isFetching.value" @click="reload"><RefreshCw class="size-4" />Refresh</Button>
  </PageHeader>

  <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
  <Card v-else-if="data && !data.zone" flush>
    <Empty title="No base DNS zone yet" body="Add a DNS provider account and your base zone (Settings → Providers) so the dashboard can read its records.">
      <RouterLink to="/settings/providers"><Button>Open settings</Button></RouterLink>
    </Empty>
  </Card>

  <template v-else-if="data?.result">
    <div class="mb-4 flex flex-wrap items-center gap-3">
      <div class="flex flex-wrap gap-1.5">
        <button type="button" :class="chip(!serverFilter)" @click="serverFilter = null">All servers</button>
        <button v-for="sv in data.servers" :key="sv.id" type="button" :class="chip(serverFilter === sv.id)" @click="serverFilter = sv.id">{{ sv.name }}</button>
      </div>
      <label class="flex items-center gap-2 text-sm">
        <input v-model="onlyIssues" type="checkbox" class="accent-current" />
        Only clients with issues <Badge :tone="issueCount ? 'warn' : 'neutral'">{{ issueCount }}</Badge>
      </label>
      <span class="ml-auto text-xs text-fg-muted">{{ clients.length }} of {{ data.result.clients.length }} clients</span>
    </div>

    <div class="space-y-3">
      <Card v-for="c in clients" :key="c.codename" flush>
        <div class="flex items-center justify-between border-b border-border px-4 py-2.5">
          <div class="flex items-center gap-2">
            <RouterLink :to="{name: 'foundClient', params: {codename: c.codename}}" class="font-semibold hover:underline">{{ c.codename }}</RouterLink>
            <Badge v-for="sid in c.serverIds" :key="sid">{{ serverName.get(sid) }}</Badge>
            <Badge v-for="sid in c.oldServerIds" :key="'old' + sid" tone="neutral" title="Still has this client's nginx site, but DNS points elsewhere">
              {{ serverName.get(sid) }} · old
            </Badge>
          </div>
          <div class="flex items-center gap-2">
            <RouterLink v-if="errs[c.codename]" :to="{name: 'foundClient', params: {codename: c.codename}}" :title="`${errs[c.codename]!.times} problems in the last 7 days`">
              <Badge :tone="errs[c.codename]!.crashes ? 'bad' : 'warn'">{{ errs[c.codename]!.times }} {{ errs[c.codename]!.crashes ? 'errors, crashes' : 'errors' }} · 7d</Badge>
            </RouterLink>
            <Badge v-if="c.hostnames.some((h) => h.issues.length)" tone="warn"><AlertTriangle class="size-3" />needs a look</Badge>
          </div>
        </div>
        <table class="w-full text-sm">
          <tbody>
            <tr
              v-for="h in c.hostnames"
              :key="h.hostname + h.serverId"
              class="border-b border-border align-top last:border-0"
              :class="h.live ? '' : 'opacity-60'"
            >
              <td class="w-72 px-4 py-2">
                <div class="font-mono text-xs">{{ h.hostname }}</div>
                <div class="mt-0.5 text-xs text-fg-muted">{{ h.componentKey ?? 'unknown component' }}</div>
              </td>
              <td class="w-36 px-4 py-2 text-xs">
                {{ h.serverId ? serverName.get(h.serverId) : '—' }}
                <div v-if="!h.live" class="text-fg-muted">old copy, no traffic</div>
              </td>
              <td class="px-4 py-2 font-mono text-xs">
                <span v-if="h.managed" class="font-sans">
                  <Badge :tone="statusTone(h.managed.status)">dashboard · {{ h.managed.status }}</Badge>
                </span>
                <span v-else-if="h.nginx?.proxyPass">→ {{ h.nginx.proxyPass }}</span>
                <span v-else-if="h.nginx?.root" class="text-fg-muted">{{ h.nginx.root }}</span>
                <span v-else class="text-fg-muted">{{ h.dns.type }} {{ h.dns.data }}</span>
              </td>
              <td class="px-4 py-2">
                <template v-if="h.pm2">
                  <Badge :tone="h.pm2.status === 'online' ? 'ok' : h.live ? 'bad' : 'neutral'">{{ h.pm2.name }} · {{ h.pm2.status }}</Badge>
                  <span class="ml-2 text-xs text-fg-muted">{{ bytes(h.pm2.memoryBytes) }}, {{ h.pm2.restarts }} restarts</span>
                </template>
              </td>
              <td class="px-4 py-2 text-right">
                <div v-for="i in h.issues" :key="i" class="text-xs text-warn">{{ i }}</div>
              </td>
            </tr>
          </tbody>
        </table>
      </Card>
    </div>

    <div class="mt-8 grid grid-cols-2 gap-4">
      <Card title="nginx sites without a DNS record here" :description="`${strayNginx.length} hostnames: usually custom domains, or leftovers.`" flush scroll>
        <ul class="max-h-72 overflow-y-auto text-sm">
          <li v-for="x in strayNginx" :key="x.serverId + x.hostname" class="flex justify-between gap-3 border-b border-border px-4 py-1.5 last:border-0">
            <span class="font-mono text-xs">{{ x.hostname }}</span>
            <span class="text-xs text-fg-muted">{{ serverName.get(x.serverId) }}</span>
          </li>
        </ul>
      </Card>
      <Card title="pm2 processes no site points at" :description="`${strayPm2.length} processes: workers, tunnels, or leftovers.`" flush scroll>
        <ul class="max-h-72 overflow-y-auto text-sm">
          <li v-for="x in strayPm2" :key="x.serverId + x.name" class="flex justify-between gap-3 border-b border-border px-4 py-1.5 last:border-0">
            <span>{{ x.name }} <span class="font-mono text-xs text-fg-muted">{{ x.port ?? '' }}</span></span>
            <span class="flex items-center gap-2 text-xs text-fg-muted">
              <Badge :tone="x.status === 'online' ? 'ok' : 'bad'">{{ x.status }}</Badge>{{ serverName.get(x.serverId) }}
            </span>
          </li>
        </ul>
      </Card>
    </div>
  </template>
</template>
