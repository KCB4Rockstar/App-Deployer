<script setup lang="ts">
// What's still on each server and cluster and whether anything depends on it, so the old pm2 servers can be emptied
// and deleted. Only reads; old Docker images are highlighted for a person to check, never removed from here.
import {computed, ref} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {RefreshCw} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes, dateTime} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'

const report = useQuery({queryKey: ['cleanup.report'], queryFn: () => trpc.cleanup.report.query(), staleTime: 60_000})
const r = computed(() => report.data.value)

type Tone = 'ok' | 'warn' | 'bad' | 'neutral'
const PM2: Record<string, {label: string; tone: Tone; hint: string}> = {
  live: {label: 'still live', tone: 'bad', hint: 'DNS still sends traffic here. Migrate the client before deleting the server.'},
  migrated: {label: 'migrated', tone: 'ok', hint: 'The client now runs on the dashboard; this pm2 app is the stopped original.'},
  old_copy: {label: 'old copy', tone: 'ok', hint: "Its hostnames point at another server now, so it gets no traffic."},
  no_site: {label: 'no site', tone: 'warn', hint: 'No nginx site proxies to it. Check what it is before removing it.'},
  system: {label: 'pm2 module', tone: 'neutral', hint: 'Part of pm2 itself.'},
}
const IMG: Record<string, {label: string; tone: Tone; hint: string}> = {
  in_use: {label: 'in use', tone: 'ok', hint: 'A running container uses it.'},
  rollback: {label: 'kept for rollback', tone: 'neutral', hint: 'Only stopped containers use it: a previous release kept so a rollback is quick.'},
  unused: {label: 'not used', tone: 'warn', hint: 'No container uses it. Check it, then remove it yourself if it is not needed.'},
  dangling: {label: 'untagged', tone: 'warn', hint: 'An untagged layer left from an older pull or build, used by nothing.'},
}
const DB: Record<string, {label: string; tone: Tone; hint: string}> = {
  deployment: {label: 'dashboard deployment', tone: 'ok', hint: 'Used by a client the dashboard runs.'},
  staging: {label: 'migration copy', tone: 'neutral', hint: 'The writable copy made for testing a migration.'},
  pm2_live: {label: 'client still on pm2', tone: 'bad', hint: 'Named after a client whose hostnames still reach a pm2 server. Which cluster that backend really uses isn’t known from here.'},
  pm2_old: {label: 'client gone from pm2', tone: 'warn', hint: 'Named after a client that no longer has a live pm2 hostname.'},
  unknown: {label: 'no client found', tone: 'warn', hint: 'No deployment, migration or client name matches. Check it before doing anything.'},
}

const showAll = ref<Record<string, boolean>>({})
const legacy = computed(() => r.value?.servers.filter((s) => s.legacy) ?? [])
const withImages = computed(() => r.value?.servers.filter((s) => s.images) ?? [])
const sortedPm2 = (s: NonNullable<typeof r.value>['servers'][number]) => {
  const order = ['live', 'no_site', 'old_copy', 'migrated', 'system']
  return [...s.pm2].sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict) || a.name.localeCompare(b.name))
}
const sortedImages = (items: NonNullable<NonNullable<typeof r.value>['servers'][number]['images']>['items']) => {
  const order = ['unused', 'dangling', 'rollback', 'in_use']
  return [...items].sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict) || b.sizeBytes - a.sizeBytes)
}
</script>

<template>
  <PageHeader
    title="Cleanup"
    description="What's left on each server and database cluster, and whether anything still depends on it. Nothing here removes anything: use it to decide, then clean up yourself."
  >
    <Button variant="secondary" :loading="report.isFetching.value" @click="report.refetch()"><RefreshCw class="size-4" />Check again</Button>
  </PageHeader>

  <p v-if="report.error.value" class="text-sm text-bad">{{ errorMessage(report.error.value) }}</p>
  <p v-else-if="report.isLoading.value" class="text-sm text-fg-muted">Checking the servers, DNS and clusters…</p>

  <template v-else-if="r">
    <p class="mb-4 text-xs text-fg-muted">Checked {{ dateTime(r.generatedAt) }} ({{ ago(r.generatedAt) }}).</p>

    <!-- Old pm2 servers -->
    <section class="mb-8">
      <h2 class="mb-2 text-sm font-semibold">Old pm2 servers</h2>
      <p v-if="!legacy.length" class="text-sm text-fg-muted">No server runs pm2 apps or nginx sites anymore.</p>
      <Card v-for="s in legacy" :key="s.id" flush class="mb-4">
        <div class="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
          <RouterLink :to="`/servers/${s.id}`" class="font-semibold hover:underline">{{ s.name }}</RouterLink>
          <span class="font-mono text-xs text-fg-muted">{{ s.publicIp }}</span>
          <Badge v-if="s.stillLive.length" tone="bad" class="ml-auto">{{ s.stillLive.length }} {{ s.stillLive.length === 1 ? 'client' : 'clients' }} still served here</Badge>
          <Badge v-else tone="ok" class="ml-auto">nothing here gets traffic</Badge>
        </div>
        <div v-if="s.stillLive.length" class="border-b border-border px-4 py-3 text-sm">
          <p class="mb-1 text-xs text-fg-muted">Move these before deleting the server:</p>
          <div class="flex flex-wrap gap-1.5">
            <RouterLink v-for="c in s.stillLive" :key="c" :to="c.includes('.') ? `/servers/${s.id}` : `/clients/found/${c}`" class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs hover:underline">{{ c }}</RouterLink>
          </div>
        </div>
        <div class="grid gap-0 md:grid-cols-2 md:divide-x md:divide-border">
          <div>
            <p class="px-4 pt-3 text-xs font-medium text-fg-muted">pm2 apps</p>
            <ul class="divide-y divide-border">
              <li
                v-for="p in showAll[s.id + 'pm2'] ? sortedPm2(s) : sortedPm2(s).slice(0, 12)"
                :key="p.name"
                class="flex flex-wrap items-center gap-2 px-4 py-2 text-sm"
              >
                <Badge :tone="PM2[p.verdict]!.tone" :title="PM2[p.verdict]!.hint">{{ PM2[p.verdict]!.label }}</Badge>
                <RouterLink v-if="p.client" :to="`/clients/found/${p.client}`" class="font-medium hover:underline">{{ p.name }}</RouterLink>
                <span v-else class="font-medium">{{ p.name }}</span>
                <span class="text-xs text-fg-muted">{{ p.status }} · {{ bytes(p.memoryBytes) }}<template v-if="p.port"> · port {{ p.port }}</template></span>
                <p v-if="p.verdict === 'live'" class="w-full truncate font-mono text-xs text-fg-muted">{{ p.liveHostnames.join(', ') }}</p>
                <p v-else-if="p.migrationStage && p.verdict !== 'migrated'" class="w-full text-xs text-fg-muted">Migration in progress ({{ p.migrationStage }})</p>
              </li>
            </ul>
            <button v-if="s.pm2.length > 12" type="button" class="px-4 py-2 text-xs underline" @click="showAll[s.id + 'pm2'] = !showAll[s.id + 'pm2']">
              {{ showAll[s.id + 'pm2'] ? 'Show fewer' : `Show all ${s.pm2.length}` }}
            </button>
          </div>
          <div>
            <p class="px-4 pt-3 text-xs font-medium text-fg-muted">nginx sites ({{ s.sites.filter((x) => x.liveNames.length).length }} of {{ s.sites.length }} still get traffic)</p>
            <ul class="divide-y divide-border">
              <li
                v-for="x in showAll[s.id + 'nginx'] ? s.sites.filter((x) => !x.liveNames.length) : s.sites.filter((x) => !x.liveNames.length).slice(0, 12)"
                :key="x.file + x.serverNames.join()"
                class="px-4 py-2 text-xs"
              >
                <span class="font-mono">{{ x.serverNames.join(', ') || x.file }}</span>
                <span class="ml-2 text-fg-muted">no traffic</span>
              </li>
            </ul>
            <p v-if="!s.sites.some((x) => !x.liveNames.length)" class="px-4 py-2 text-xs text-fg-muted">Every site here still gets traffic.</p>
            <button
              v-if="s.sites.filter((x) => !x.liveNames.length).length > 12"
              type="button"
              class="px-4 py-2 text-xs underline"
              @click="showAll[s.id + 'nginx'] = !showAll[s.id + 'nginx']"
            >
              {{ showAll[s.id + 'nginx'] ? 'Show fewer' : `Show all ${s.sites.filter((x) => !x.liveNames.length).length} without traffic` }}
            </button>
          </div>
        </div>
      </Card>
    </section>

    <!-- Docker images -->
    <section class="mb-8">
      <h2 class="mb-1 text-sm font-semibold">Docker images</h2>
      <p class="mb-2 text-xs text-fg-muted">
        Images no container uses are highlighted for you to check. Nothing is removed from here. A previous release kept for a quick rollback shows as
        "kept for rollback".
      </p>
      <p v-if="!withImages.length" class="text-sm text-fg-muted">No server runs Docker yet.</p>
      <Card v-for="s in withImages" :key="s.id" flush class="mb-4">
        <div class="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
          <RouterLink :to="`/servers/${s.id}`" class="font-semibold hover:underline">{{ s.name }}</RouterLink>
          <Badge v-if="s.images!.unusedBytes" tone="warn" class="ml-auto">{{ bytes(s.images!.unusedBytes) }} in images nothing uses</Badge>
          <Badge v-else-if="!s.images!.error" tone="ok" class="ml-auto">every image is used</Badge>
        </div>
        <p v-if="s.images!.error" class="px-4 py-3 text-sm text-fg-muted">{{ s.images!.error }}</p>
        <ul v-else class="divide-y divide-border">
          <li v-for="i in sortedImages(s.images!.items)" :key="i.id" class="flex flex-wrap items-center gap-2 px-4 py-2 text-sm" :class="i.verdict === 'unused' || i.verdict === 'dangling' ? 'bg-warn/5' : ''">
            <Badge :tone="IMG[i.verdict]!.tone" :title="IMG[i.verdict]!.hint">{{ IMG[i.verdict]!.label }}</Badge>
            <span class="min-w-0 truncate font-mono text-xs">{{ i.tags.join(', ') || i.id.replace('sha256:', '').slice(0, 12) }}</span>
            <span class="ml-auto shrink-0 text-xs text-fg-muted">{{ bytes(i.sizeBytes) }} · built {{ ago(i.created) }}</span>
            <p v-if="i.containers.length" class="w-full truncate text-xs text-fg-muted">{{ i.containers.map((c) => `${c.name} (${c.state})`).join(', ') }}</p>
          </li>
        </ul>
      </Card>
    </section>

    <!-- Databases -->
    <section>
      <h2 class="mb-1 text-sm font-semibold">Databases</h2>
      <p class="mb-2 text-xs text-fg-muted">
        Each database on the clusters and what it belongs to. Old databases are matched to clients by name (athdb is ath), so treat "no client found" as a
        question, not an answer.
      </p>
      <div class="grid gap-4 md:grid-cols-2">
        <Card v-for="c in r.clusters" :key="c.id" :title="c.name" flush>
          <p v-if="c.error" class="px-4 py-3 text-sm text-bad">{{ c.error }}</p>
          <ul v-else class="divide-y divide-border">
            <li v-for="d in c.databases" :key="d.name" class="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
              <span class="font-mono text-xs">{{ d.name }}</span>
              <RouterLink v-if="d.client" :to="d.verdict === 'deployment' ? `/clients/${d.client}` : `/clients/found/${d.client}`" class="text-xs text-fg-muted hover:underline">{{ d.client }}</RouterLink>
              <span class="ml-auto text-xs text-fg-muted">{{ bytes(d.sizeBytes) }}</span>
              <Badge :tone="DB[d.verdict]!.tone" :title="DB[d.verdict]!.hint">{{ DB[d.verdict]!.label }}</Badge>
            </li>
          </ul>
        </Card>
      </div>
    </section>
  </template>
</template>
