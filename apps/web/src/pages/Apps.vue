<script setup lang="ts">
import {computed, ref} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {ArrowUpCircle, FileDown, Plus, Settings2} from 'lucide-vue-next'
import {downloadAppGuide} from '@/lib/appGuide'
import {trpc, errorMessage} from '@/lib/trpc'
import PageHeader from '@/components/PageHeader.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'
import SearchBox from '@/components/SearchBox.vue'
import {matches, useSearchParam} from '@/lib/search'
import NewAppDeployment from '@/components/NewAppDeployment.vue'
import {useComponentVersions} from '@/lib/versions'

// The apps (made deployable from GitHub in Settings → Apps) and where each is deployed.
const apps = useQuery({queryKey: ['components.apps'], queryFn: () => trpc.components.apps.query()})
const deployments = useQuery({queryKey: ['deployments.list'], queryFn: () => trpc.deployments.list.query(), refetchInterval: 30_000})

type Deployment = NonNullable<typeof deployments.data.value>[number]
const search = useSearchParam()
const statusTone = (s: string) => (s === 'healthy' ? 'ok' : s === 'failed' ? 'bad' : s === 'stopped' ? 'neutral' : 'warn')
const matchesDeployment = (d: Deployment) =>
  matches(search.value, d.displayName, d.codename, d.appName, d.serverName, d.status, d.databaseName, ...d.components.flatMap((c) => [c.name, ...c.hostnames]))

// The newest release of every component that builds an image (GHCR, newest first), to show what's behind.
const versions = useComponentVersions(() => (apps.data.value ?? []).flatMap((a) => a.components.filter((k) => k.image).map((k) => k.key)))
const latestOf = (key: string) => versions.data.value?.[key]?.versions[0] ?? null
/** A running component with a newer release: its newest version, else null. */
const newerFor = (k: {key: string; version: string | null}) => {
  const latest = latestOf(k.key)
  return k.version && latest && latest !== k.version ? latest : null
}
const behind = (d: Deployment) => d.components.some((k) => newerFor(k))
const outdated = computed(() => (deployments.data.value ?? []).filter(behind))
const onlyOutdated = ref(false)

const cards = computed(() =>
  (apps.data.value ?? [])
    .map((a) => {
      const all = (deployments.data.value ?? []).filter((d) => d.appKey === a.key)
      const shown = all.filter((d) => matchesDeployment(d) && (!onlyOutdated.value || behind(d)))
      return {app: a, all, shown, hit: !search.value || shown.length > 0 || matches(search.value, a.name, a.key)}
    })
    .filter((c) => c.hit && (!onlyOutdated.value || c.shown.length > 0)),
)

/** Where a deployment's database is: its server's own Postgres. */
function dbPlace(d: Deployment) {
  if (d.databaseName) return `${d.serverName ?? 'the machine'}'s Postgres · ${d.databaseName}`
  return null
}

const deployOpen = ref(false)
const deployApp = ref<string | undefined>()
function deploy(appId?: string) {
  deployApp.value = appId
  deployOpen.value = true
}
</script>

<template>
  <PageHeader title="Apps" description="Your apps and where each one is deployed.">
    <Button variant="ghost" title="Download docs/APP-GUIDE.md: how to make a repo deployable here" @click="downloadAppGuide"><FileDown class="size-4" />App guide</Button>
    <RouterLink :to="{name: 'settings', params: {tab: 'components'}}"><Button variant="secondary"><Settings2 class="size-4" />Edit apps</Button></RouterLink>
    <Button @click="deploy()"><Plus class="size-4" />Deploy</Button>
  </PageHeader>
  <NewAppDeployment v-model:open="deployOpen" :app-id="deployApp" />
  <div class="mb-4 flex flex-wrap items-center gap-3">
    <div class="min-w-64 flex-1"><SearchBox v-model="search" placeholder="Search apps, deployments, hostnames, servers" /></div>
    <p v-if="versions.isLoading.value" class="text-sm text-fg-muted">Checking for newer releases…</p>
    <button
      v-else-if="outdated.length"
      type="button"
      class="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm"
      :class="onlyOutdated ? 'border-warn bg-warn/15 text-warn' : 'border-border text-warn hover:bg-muted'"
      :title="onlyOutdated ? 'Show every deployment' : 'Show only the deployments with a newer release'"
      @click="onlyOutdated = !onlyOutdated"
    >
      <ArrowUpCircle class="size-4" />{{ outdated.length }} out of date{{ onlyOutdated ? ' · show all' : '' }}
    </button>
    <p v-else-if="versions.data.value && deployments.data.value?.length" class="text-sm text-ok">Everything is on its newest release.</p>
  </div>

  <p v-if="apps.error.value || deployments.error.value" class="text-sm text-bad">{{ errorMessage(apps.error.value ?? deployments.error.value) }}</p>
  <Empty
    v-else-if="apps.data.value && !cards.length && !search"
    title="No apps yet"
    body="Make one of your GitHub repos deployable in Settings → Apps (it needs a deployer.json; the app guide says how), then deploy it from here."
  >
    <Button variant="secondary" @click="downloadAppGuide"><FileDown class="size-4" />Download the app guide</Button>
  </Empty>
  <p v-else-if="apps.data.value && !cards.length" class="text-sm text-fg-muted">Nothing matches "{{ search }}".</p>

  <div class="space-y-6">
    <Card v-for="c in cards" :key="c.app.id" :title="c.app.name" :description="c.app.notes ?? undefined" flush :data-subsection="c.app.name">
      <template #actions>
        <Button size="sm" variant="secondary" @click="deploy(c.app.id)"><Plus class="size-4" />Deploy</Button>
      </template>
      <p class="border-b border-border px-4 py-2 text-xs text-fg-muted">
        <template v-if="c.app.components.length">
          <span v-for="k in c.app.components" :key="k.key" class="mr-3">
            {{ k.name }} <span class="font-mono">{{ k.image ?? 'no image' }}</span>
            <template v-if="k.image">
              · newest
              <span v-if="versions.data.value?.[k.key]?.error" class="text-bad" :title="versions.data.value[k.key]!.error!">can't tell</span>
              <span v-else class="font-mono">{{ latestOf(k.key) ?? (versions.isLoading.value ? '…' : 'none yet') }}</span>
            </template>
          </span>
        </template>
        <template v-else>No components: its deployer.json lists them (Settings → Apps → Update from GitHub).</template>
      </p>
      <p v-if="!c.all.length" class="px-4 py-3 text-sm text-fg-muted">Not deployed anywhere yet.</p>
      <table v-else class="w-full text-sm">
        <thead class="text-left text-xs text-fg-muted">
          <tr class="border-b border-border">
            <th class="px-4 py-2 font-medium">Deployment</th>
            <th class="px-4 py-2 font-medium">Status</th>
            <th class="px-4 py-2 font-medium">Running</th>
            <th class="px-4 py-2 font-medium">Server</th>
            <th class="px-4 py-2 font-medium">Database</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="d in c.shown"
            :key="d.id"
            class="border-b border-border last:border-0 hover:bg-muted/60"
            :data-subsection="`${c.app.name} · ${d.displayName}`"
            data-subsection-level="3"
            :data-subsection-href="`/deployments/${d.codename}?app=${d.appKey}`"
          >
            <td class="px-4 py-2.5">
              <RouterLink :to="{name: 'deployment', params: {codename: d.codename}, query: {app: d.appKey}}" class="font-medium hover:underline">{{ d.displayName }}</RouterLink>
              <div class="mt-0.5 space-x-3 text-xs">
                <a v-for="h in d.components.flatMap((k) => k.hostnames)" :key="h" :href="`https://${h}`" target="_blank" rel="noopener" class="font-mono text-fg-muted hover:underline">{{ h }}</a>
              </div>
            </td>
            <td class="px-4 py-2.5"><Badge :tone="statusTone(d.status)">{{ d.status }}</Badge></td>
            <td class="px-4 py-2.5 text-xs">
              <span v-for="k in d.components" :key="k.key" class="mr-3">
                {{ k.name }} <span class="font-mono text-fg-muted">{{ k.version ?? '—' }}</span>
                <RouterLink
                  v-if="newerFor(k)"
                  :to="{name: 'deployment', params: {codename: d.codename}, query: {app: d.appKey}}"
                  class="ml-1 font-mono text-warn hover:underline"
                  :title="`${newerFor(k)} is out: update from the deployment's page (Update to latest)`"
                  >→ {{ newerFor(k) }}</RouterLink
                >
              </span>
            </td>
            <td class="px-4 py-2.5 text-xs">
              <RouterLink v-if="d.serverId" :to="{name: 'server', params: {id: d.serverId}}" class="hover:underline">{{ d.serverName }}</RouterLink>
              <span v-else class="text-fg-muted">—</span>
            </td>
            <td class="px-4 py-2.5 text-xs">{{ dbPlace(d) ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </Card>
  </div>
</template>
