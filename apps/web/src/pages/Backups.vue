<script setup lang="ts">
// Every backup stored, grouped by client: the bucket's backups, local machines' dumps (and their uploads), and files in
// the bucket's backup folder the dashboard has no record of. Backups of databases no client uses get a section of their own.
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {useRoute, useRouter} from 'vue-router'
import {ChevronRight, Download, History, Search, Trash2} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes, dateTime} from '@/lib/format'
import {backupTrigger} from '@/lib/backups'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'
import Field from '@/components/ui/Field.vue'
import HelperServerPicker from '@/components/HelperServerPicker.vue'
import TaskModal from '@/components/TaskModal.vue'

const qc = useQueryClient()
const route = useRoute()
const router = useRouter()
const q = useQuery({queryKey: ['backups.everything'], queryFn: () => trpc.backups.everything.query()})
type Item = NonNullable<typeof q.data.value>['items'][number]

// ---- filters (kept in the address, so a filtered view can be linked to)
const qs = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const NO_CLIENT = '-'
const client = ref(qs('client'))
const where = ref((qs('where') || 'all') as 'all' | 'cloud' | 'local' | 'file')
const trigger = ref(qs('trigger'))
const range = ref((qs('range') || 'all') as '24h' | '7d' | '30d' | 'all')
const search = ref(qs('q'))
watch([client, where, trigger, range, search], () =>
  router.replace({
    query: Object.fromEntries(
      Object.entries({client: client.value, where: where.value === 'all' ? '' : where.value, trigger: trigger.value, range: range.value === 'all' ? '' : range.value, q: search.value.trim()}).filter(
        ([, v]) => v,
      ),
    ),
  }),
)

const items = computed(() => q.data.value?.items ?? [])
const byName = (a: string, b: string) => a.localeCompare(b, undefined, {sensitivity: 'base', numeric: true})
const clientOptions = computed(() => {
  const m = new Map<string, {code: string; name: string; deleted: boolean}>()
  for (const i of items.value) if (i.client) m.set(i.client.code, i.client)
  return [...m.values()].sort((a, b) => byName(a.name, b.name))
})
const triggerOptions = computed(() => [...new Set(items.value.map((i) => i.reason).filter((r): r is string => !!r))].sort((a, b) => byName(backupTrigger(a), backupTrigger(b))))

function placeText(i: Item) {
  if (i.source === 'local') return `${i.place}'s own Postgres`
  return i.place ?? ''
}
const shown = computed(() => {
  const hours = {'24h': 24, '7d': 168, '30d': 720, all: null}[range.value]
  const since = hours ? Date.now() - hours * 3600_000 : null
  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean)
  return items.value.filter((i) => {
    if (client.value === NO_CLIENT ? !!i.client : client.value && i.client?.code !== client.value) return false
    if (where.value !== 'all' && i.source !== where.value) return false
    if (trigger.value && i.reason !== trigger.value) return false
    if (since && +new Date(i.createdAt) < since) return false
    if (!words.length) return true
    const text = [i.client?.name, i.client?.code, i.owner, i.database, placeText(i), i.reason && backupTrigger(i.reason), i.description, i.requestedBy, dateTime(i.createdAt), i.key]
      .join(' ')
      .toLowerCase()
    return words.every((w) => text.includes(w))
  })
})

// ---- groups: one per client by name, then the backups with no client
type Group = {key: string; title: string; code: string | null; deleted: boolean; rows: Item[]; size: number; last: string | Date | null}
const groups = computed<Group[]>(() => {
  const m = new Map<string, Group>()
  for (const i of shown.value) {
    const key = i.client?.code ?? NO_CLIENT
    let g = m.get(key)
    if (!g) m.set(key, (g = {key, title: i.client?.name ?? 'No deployment', code: i.client?.code ?? null, deleted: !!i.client?.deleted, rows: [], size: 0, last: null}))
    g.rows.push(i)
    g.size += i.sizeBytes ?? 0
    if (!g.last || +new Date(i.createdAt) > +new Date(g.last)) g.last = i.createdAt
  }
  const all = [...m.values()]
  const none = all.filter((g) => g.key === NO_CLIENT)
  return [...all.filter((g) => g.key !== NO_CLIENT).sort((a, b) => byName(a.title, b.title)), ...none]
})
const totals = computed(() => ({
  count: shown.value.length,
  size: shown.value.reduce((n, i) => n + (i.sizeBytes ?? 0), 0),
  last: shown.value[0]?.createdAt ?? null,
  missing: shown.value.filter((i) => i.inBucket === false).length,
}))

const open = ref(new Set<string>())
const filtered = computed(() => !!(client.value || search.value.trim() || trigger.value || where.value !== 'all' || range.value !== 'all'))
const isOpen = (g: Group) => open.value.has(g.key) || (filtered.value && groups.value.length === 1)
function toggleGroup(key: string) {
  const s = new Set(open.value)
  if (s.has(key)) s.delete(key)
  else s.add(key)
  open.value = s
}
const allOpen = computed(() => groups.value.length > 0 && groups.value.every((g) => open.value.has(g.key)))
function toggleAllGroups() {
  open.value = allOpen.value ? new Set() : new Set(groups.value.map((g) => g.key))
}

// ---- where each one is
function where_(i: Item): {text: string; tone: 'ok' | 'warn' | 'bad' | 'neutral'; title: string}[] {
  const out: {text: string; tone: 'ok' | 'warn' | 'bad' | 'neutral'; title: string}[] = []
  if (i.status === 'running') return [{text: 'in progress', tone: 'warn', title: 'Still being made'}]
  if (i.source === 'file') return [{text: 'bucket only', tone: 'neutral', title: `In the bucket, but the dashboard has no record of it: ${i.key}`}]
  if (i.source === 'cloud')
    out.push(i.inBucket === false ? {text: 'missing from bucket', tone: 'bad', title: `The dashboard lists it, but the bucket has no ${i.key}`} : {text: 'bucket', tone: 'ok', title: i.key ?? ''})
  if (i.source === 'local') {
    out.push(i.onServer ? {text: 'on the machine', tone: 'ok', title: `Dump kept on ${i.place}`} : {text: 'gone from the machine', tone: 'neutral', title: `No longer on ${i.place} (kept for a set number of days)`})
    if (i.offsite === 'uploaded')
      out.push(i.inBucket === false ? {text: 'missing from bucket', tone: 'bad', title: `Uploaded, but the bucket no longer has ${i.key}`} : {text: 'bucket', tone: 'ok', title: i.key ?? ''})
    else if (i.offsite === 'failed') out.push({text: 'upload failed', tone: 'bad', title: "Its copy didn't reach the bucket"})
    else if (i.offsite === 'waiting' || i.offsite === 'uploading') out.push({text: 'uploading', tone: 'warn', title: 'Its copy is on the way to the bucket'})
  }
  return out
}

// ---- restore into a new database: any backup the bucket has, onto a cluster and name picked here
const canRestore = (i: Item) => i.status === 'succeeded' && !!i.key && i.inBucket === true
const restoring = ref<Item | null>(null)
const restoreOpen = computed({get: () => !!restoring.value, set: (v) => !v && (restoring.value = null)})
const restoreCluster = ref('')
const restoreName = ref('')
const restoreServer = ref('')
const clusters = useQuery({queryKey: ['clusters.list'], queryFn: () => trpc.clusters.list.query(), enabled: restoreOpen})
const restoreHelpers = useQuery({queryKey: ['clusters.helpers', 'restore'], queryFn: () => trpc.clusters.helpers.query(), enabled: restoreOpen})
function askRestore(i: Item) {
  restoring.value = i
  restoreCluster.value = ''
  restoreServer.value = ''
  const base = (i.database ?? 'restored').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, '') || 'restored'
  restoreName.value = `${base.slice(0, 50)}_restored`
  restoreTo.reset()
  restoreHelpers.refetch()
}
// Whether the name is free on the cluster picked, checked as it's typed (after a short pause).
const nameToCheck = ref('')
let nameTimer: ReturnType<typeof setTimeout> | undefined
watch([restoreName, restoreCluster], () => {
  clearTimeout(nameTimer)
  nameTimer = setTimeout(() => (nameToCheck.value = restoreName.value.trim()), 300)
})
const nameCheck = useQuery({
  queryKey: computed(() => ['backups.newNameCheck', restoreCluster.value, nameToCheck.value]),
  queryFn: () => trpc.backups.newNameCheck.query({clusterId: restoreCluster.value, name: nameToCheck.value}),
  enabled: computed(() => restoreOpen.value && !!restoreCluster.value && !!nameToCheck.value),
  retry: false,
})
const nameOk = computed(() => nameToCheck.value === restoreName.value.trim() && nameCheck.data.value?.blocked === null)
const openTaskId = ref<string | null>(null)
const restoreTo = useMutation({
  mutationFn: () =>
    trpc.backups.restoreTo.mutate({key: restoring.value!.key!, clusterId: restoreCluster.value, name: restoreName.value.trim(), serverId: restoreServer.value}),
  onSuccess: (r) => {
    restoring.value = null
    openTaskId.value = r.taskId
  },
})

// ---- download
const canDownload = (i: Item) => i.status === 'succeeded' && (i.source !== 'local' || i.offsite === 'uploaded') && i.inBucket !== false
const download = useMutation({
  mutationFn: (i: Item) =>
    i.source === 'cloud'
      ? trpc.backups.download.mutate({id: i.id})
      : i.source === 'local'
        ? trpc.localBackups.download.mutate({backupId: i.id})
        : trpc.backups.downloadFile.mutate({key: i.key!}),
  onSuccess: (r) => {
    window.location.href = r.url
  },
})

// ---- delete: the bucket's backups, unrecorded files, and local machines' backups (their dump on the machine, from
// agent 0.30.0 while it's online, and their off-site copy). Not while a local backup is still uploading.
const deletable = (i: Item) => i.status === 'succeeded' && !(i.source === 'local' && (i.offsite === 'waiting' || i.offsite === 'uploading'))
const selected = ref(new Set<string>())
const selectedRows = computed(() => items.value.filter((i) => selected.value.has(i.id)))
const selectedSize = computed(() => selectedRows.value.reduce((n, i) => n + (i.sizeBytes ?? 0), 0))
function toggle(id: string) {
  const s = new Set(selected.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  selected.value = s
}
function groupSelectable(g: Group) {
  return g.rows.filter(deletable)
}
const groupAll = (g: Group) => groupSelectable(g).length > 0 && groupSelectable(g).every((i) => selected.value.has(i.id))
function toggleGroupSelect(g: Group) {
  const s = new Set(selected.value)
  const on = !groupAll(g)
  for (const i of groupSelectable(g)) on ? s.add(i.id) : s.delete(i.id)
  selected.value = s
}
const deleteOpen = ref(false)
const remove = useMutation({
  mutationFn: async () => {
    const ids = selectedRows.value.filter((i) => i.source === 'cloud').map((i) => i.id)
    const keys = selectedRows.value.filter((i) => i.source === 'file').map((i) => i.key!)
    const locals = selectedRows.value.filter((i) => i.source === 'local').map((i) => i.id)
    const failed: string[] = []
    const keptOnMachine: string[] = []
    for (let n = 0; n < ids.length; n += 200) failed.push(...(await trpc.backups.remove.mutate({ids: ids.slice(n, n + 200)})).failed)
    for (let n = 0; n < keys.length; n += 200) failed.push(...(await trpc.backups.removeFiles.mutate({keys: keys.slice(n, n + 200)})).failed)
    for (let n = 0; n < locals.length; n += 200) {
      const r = await trpc.localBackups.removeBackups.mutate({ids: locals.slice(n, n + 200)})
      failed.push(...r.failed)
      keptOnMachine.push(...r.keptOnMachine)
    }
    return {failed, keptOnMachine}
  },
  onSuccess: (r) => {
    selected.value = new Set()
    if (!r.failed.length && !r.keptOnMachine.length) deleteOpen.value = false
  },
  onSettled: () => {
    qc.invalidateQueries({queryKey: ['backups.everything']})
    qc.invalidateQueries({queryKey: ['backups.list']})
    qc.invalidateQueries({queryKey: ['localBackups.server']})
  },
})
const selectedLocal = computed(() => selectedRows.value.filter((i) => i.source === 'local'))

const chip = (active: boolean) => `rounded-md border px-2.5 py-1 text-xs ${active ? 'border-fg bg-fg text-bg' : 'border-border text-fg-muted hover:text-fg'}`
const selectClass = 'h-9 rounded-md border border-border bg-panel px-2 text-sm'
const WHERE = [
  {v: 'all', label: 'Everywhere'},
  {v: 'cloud', label: 'Cluster backups'},
  {v: 'local', label: 'Local machines'},
  {v: 'file', label: 'Unrecorded files'},
] as const
</script>

<template>
  <PageHeader title="Backups" description="Every backup stored, by deployment: cluster databases' backups in the bucket, local machines' dumps and their uploads, and any file in the bucket's backup folder the dashboard has no record of." />

  <div class="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
    <Card>
      <p class="text-xs text-fg-muted">Backups{{ filtered ? ' shown' : '' }}</p>
      <p class="tabular mt-1 text-2xl font-semibold">{{ totals.count }}</p>
    </Card>
    <Card>
      <p class="text-xs text-fg-muted">Their total size</p>
      <p class="tabular mt-1 text-2xl font-semibold">{{ bytes(totals.size) }}</p>
    </Card>
    <Card>
      <p class="text-xs text-fg-muted">In the bucket{{ q.data.value?.bucket ? ` (${q.data.value.bucket.name})` : '' }}</p>
      <p class="tabular mt-1 text-2xl font-semibold">
        <template v-if="q.data.value?.bucket?.sizeBytes != null">{{ bytes(q.data.value.bucket.sizeBytes) }}</template>
        <template v-else>—</template>
      </p>
      <p class="text-xs text-fg-muted">
        <template v-if="q.data.value?.bucket?.files != null">{{ q.data.value.bucket.files }} file{{ q.data.value.bucket.files === 1 ? '' : 's' }}, the whole backup folder</template>
        <template v-else-if="q.data.value && !q.data.value.bucket">Not set up</template>
      </p>
    </Card>
    <Card>
      <p class="text-xs text-fg-muted">Newest{{ filtered ? ' shown' : '' }}</p>
      <p class="mt-1 text-2xl font-semibold">{{ totals.last ? ago(totals.last) : '—' }}</p>
      <p v-if="totals.last" class="font-mono text-xs text-fg-muted">{{ dateTime(totals.last) }}</p>
    </Card>
  </div>

  <p v-if="q.data.value?.bucket?.error" class="mb-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm">
    The bucket couldn't be listed, so files it has that the dashboard doesn't know of aren't shown: {{ q.data.value.bucket.error }}
  </p>
  <p v-if="totals.missing" class="mb-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm">
    {{ totals.missing }} backup{{ totals.missing === 1 ? ' is' : 's are' }} on the dashboard's list but not in the bucket (marked "missing from bucket" below).
  </p>

  <Card flush>
    <div class="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
      <label class="relative block w-full max-w-xs">
        <Search class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-fg-muted" />
        <Input v-model="search" placeholder="Search database, description, who, file…" class="pl-8" autocomplete="off" />
      </label>
      <select v-model="client" :class="selectClass" aria-label="Deployment">
        <option value="">All deployments</option>
        <option v-for="c in clientOptions" :key="c.code" :value="c.code">{{ c.name }} ({{ c.code }}){{ c.deleted ? ' — deleted' : '' }}</option>
        <option :value="NO_CLIENT">No deployment</option>
      </select>
      <select v-model="trigger" :class="selectClass" aria-label="Trigger">
        <option value="">Any trigger</option>
        <option v-for="t in triggerOptions" :key="t" :value="t">{{ backupTrigger(t) }}</option>
      </select>
      <select v-model="range" :class="selectClass" aria-label="When">
        <option value="all">Any time</option>
        <option value="24h">Last 24 hours</option>
        <option value="7d">Last 7 days</option>
        <option value="30d">Last 30 days</option>
      </select>
      <div class="flex flex-wrap gap-1.5">
        <button v-for="w in WHERE" :key="w.v" type="button" :class="chip(where === w.v)" @click="where = w.v">{{ w.label }}</button>
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-3 border-b border-border px-4 py-2 text-sm">
      <span class="text-fg-muted">{{ groups.length }} group{{ groups.length === 1 ? '' : 's' }}</span>
      <Button size="sm" variant="ghost" :disabled="!groups.length" @click="toggleAllGroups">{{ allOpen ? 'Collapse all' : 'Expand all' }}</Button>
      <template v-if="selectedRows.length">
        <span class="ml-auto text-fg-muted">{{ selectedRows.length }} selected · {{ bytes(selectedSize) }}</span>
        <Button size="sm" variant="danger" @click="(deleteOpen = true), remove.reset()"><Trash2 class="size-3.5" />Delete</Button>
        <Button size="sm" variant="ghost" @click="selected = new Set()">Clear</Button>
      </template>
    </div>

    <p v-if="q.isLoading.value" class="px-4 py-3 text-sm text-fg-muted">Loading, and listing the bucket…</p>
    <p v-else-if="q.error.value" class="px-4 py-3 text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <p v-else-if="!groups.length" class="px-4 py-3 text-sm text-fg-muted">{{ items.length ? 'No backups match.' : 'No backups yet.' }}</p>

    <section v-for="g in groups" :key="g.key" class="border-b border-border last:border-0">
      <div :class="['flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 hover:bg-muted/60', g.key === NO_CLIENT && 'bg-muted/30']" @click="toggleGroup(g.key)">
        <ChevronRight :class="['size-4 text-fg-muted transition-transform', isOpen(g) && 'rotate-90']" />
        <span class="font-medium">{{ g.title }}</span>
        <RouterLink v-if="g.code && !g.deleted" :to="{name: 'deployment', params: {codename: g.code}}" class="font-mono text-xs text-fg-muted hover:underline" @click.stop>{{ g.code }}</RouterLink>
        <span v-else-if="g.code" class="font-mono text-xs text-fg-muted">{{ g.code }}</span>
        <Badge v-if="g.deleted">deleted</Badge>
        <span v-if="g.key === NO_CLIENT" class="text-xs text-fg-muted">databases no deployment uses, and unrecorded files</span>
        <span class="ml-auto flex gap-4 text-xs text-fg-muted">
          <span class="tabular">{{ g.rows.length }} backup{{ g.rows.length === 1 ? '' : 's' }}</span>
          <span class="tabular w-20 text-right">{{ bytes(g.size) }}</span>
          <span class="w-28 text-right" :title="g.last ? dateTime(g.last) : ''">newest {{ g.last ? ago(g.last) : '—' }}</span>
        </span>
      </div>
      <div v-if="isOpen(g)" class="overflow-x-auto border-t border-border">
        <table class="w-full text-sm">
          <thead class="text-left text-xs text-fg-muted">
            <tr class="border-b border-border">
              <th class="w-8 py-2 pl-4">
                <input type="checkbox" :checked="groupAll(g)" :disabled="!groupSelectable(g).length" title="Select all in this group" @change="toggleGroupSelect(g)" />
              </th>
              <th class="px-3 py-2 font-medium whitespace-nowrap">Date and time</th>
              <th class="px-3 py-2 font-medium">Database</th>
              <th class="px-3 py-2 font-medium">Trigger</th>
              <th class="px-3 py-2 font-medium">Description</th>
              <th class="px-3 py-2 font-medium">By</th>
              <th class="px-3 py-2 font-medium">Stored</th>
              <th class="px-3 py-2 text-right font-medium">Size</th>
              <th class="px-4 py-2" />
            </tr>
          </thead>
          <tbody>
            <tr v-for="i in g.rows" :key="i.id" class="border-b border-border align-top last:border-0">
              <td class="py-2 pl-4"><input v-if="deletable(i)" type="checkbox" :checked="selected.has(i.id)" @change="toggle(i.id)" /></td>
              <td class="px-3 py-2 font-mono text-xs whitespace-nowrap" :title="new Date(i.createdAt).toISOString()">{{ dateTime(i.createdAt) }}</td>
              <td class="px-3 py-2">
                <div class="font-mono text-xs">{{ i.database ?? '—' }}</div>
                <div v-if="placeText(i)" class="text-xs text-fg-muted">{{ placeText(i) }}</div>
                <div v-if="i.owner" class="text-xs text-fg-muted">{{ i.owner }}</div>
                <div v-if="i.source === 'file'" class="max-w-72 truncate font-mono text-[11px] text-fg-muted" :title="i.key ?? ''">{{ i.key }}</div>
              </td>
              <td class="px-3 py-2 whitespace-nowrap">{{ i.reason ? backupTrigger(i.reason) : '—' }}</td>
              <td class="min-w-48 px-3 py-2 break-words">{{ i.description ?? '—' }}</td>
              <td class="px-3 py-2 text-xs whitespace-nowrap text-fg-muted">{{ i.requestedBy ?? '—' }}</td>
              <td class="px-3 py-2">
                <div class="flex flex-wrap gap-1">
                  <Badge v-for="w in where_(i)" :key="w.text" :tone="w.tone" :title="w.title">{{ w.text }}</Badge>
                </div>
              </td>
              <td class="tabular px-3 py-2 text-right font-mono text-xs whitespace-nowrap">{{ bytes(i.sizeBytes) }}</td>
              <td class="px-4 py-1.5 text-right whitespace-nowrap">
                <Button
                  v-if="canDownload(i)"
                  size="icon"
                  variant="ghost"
                  title="Download (link valid 15 minutes; recorded in the audit log)"
                  :loading="download.isPending.value && download.variables.value?.id === i.id"
                  @click="download.mutate(i)"
                >
                  <Download class="size-3.5" />
                </Button>
                <Button v-if="canRestore(i)" size="sm" variant="ghost" title="Restore it into a new database on a cluster" @click="askRestore(i)">
                  <History class="size-3.5" />Restore
                </Button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </Card>
  <p v-if="download.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(download.error.value) }}</p>
  <p class="mt-3 text-xs text-fg-muted">
    Restore here puts a backup into a new database, and nothing that exists changes; to put a deployment's own database back as it was, restore from the deployment's page. A local machine's dumps are restored from its server page. Sizes are of the dump files.
  </p>

  <Modal v-model:open="deleteOpen" :title="`Delete ${selectedRows.length} backup${selectedRows.length === 1 ? '' : 's'}?`" wide>
    <p class="mb-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm">
      The files are deleted from the bucket for good ({{ bytes(selectedSize) }}). They can't be downloaded or restored afterwards.
      <template v-if="selectedLocal.length">
        Local machines' dumps ({{ selectedLocal.length }}) are deleted on the machine too, if it's online with agent 0.30.0 or later; otherwise a dump stays
        there until it's older than the days the machine keeps them.
      </template>
    </p>
    <ul class="mb-3 max-h-60 space-y-0.5 overflow-y-auto text-sm">
      <li v-for="i in selectedRows" :key="i.id">
        <span class="font-mono text-xs">{{ dateTime(i.createdAt) }}</span>
        <span class="ml-2">{{ i.client?.name ?? 'No deployment' }}</span>
        <span class="ml-2 font-mono text-xs text-fg-muted">{{ i.source === 'file' ? i.key : i.database }}</span>
        <span v-if="i.source === 'local'" class="ml-2 text-xs text-fg-muted">on {{ i.place }}</span>
      </li>
    </ul>
    <div class="flex gap-2">
      <Button variant="danger" :loading="remove.isPending.value" @click="remove.mutate()">Delete for good</Button>
      <Button variant="ghost" @click="deleteOpen = false">Cancel</Button>
    </div>
    <p v-if="remove.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(remove.error.value) }}</p>
    <p v-else-if="remove.data.value?.failed.length" class="mt-2 text-sm text-bad">Some couldn't be deleted: {{ remove.data.value.failed.join('; ') }}</p>
    <p v-if="remove.data.value?.keptOnMachine.length" class="mt-2 text-sm text-fg-muted">
      Deleted, but these dumps stay on their machine (offline, or its agent is older than 0.30.0) until they age out:
      {{ remove.data.value.keptOnMachine.join('; ') }}
    </p>
  </Modal>

  <Modal v-model:open="restoreOpen" title="Restore into a new database" wide>
    <template v-if="restoring">
      <div class="mb-3 rounded-md border border-border bg-muted/50 p-3 text-sm">
        <div>
          <strong>{{ restoring.client?.name ?? 'No deployment' }}</strong>
          <span v-if="restoring.database" class="ml-2 font-mono text-xs">{{ restoring.database }}</span>
          <span class="ml-2 text-fg-muted">{{ dateTime(restoring.createdAt) }} · {{ bytes(restoring.sizeBytes) }}</span>
        </div>
        <div v-if="restoring.description" class="mt-1 text-fg-muted">{{ restoring.description }}</div>
        <div class="mt-1 font-mono text-xs break-all text-fg-muted">{{ restoring.key }}</div>
      </div>
      <p class="mb-3 text-sm text-fg-muted">
        A new, empty database is made with a login of the same name, which owns everything restored into it. Nothing that exists is changed. To run a deployment on it
        afterwards, use "Switch the database" on the deployment's page.
      </p>
      <div class="mb-3 grid grid-cols-2 gap-3">
        <Field label="Cluster">
          <select v-model="restoreCluster" :class="[selectClass, 'w-full']">
            <option value="" disabled>Pick a cluster</option>
            <option v-for="c in clusters.data.value ?? []" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </Field>
        <Field label="New database name" :error="restoreCluster && nameToCheck === restoreName.trim() ? (nameCheck.data.value?.blocked ?? (nameCheck.error.value ? errorMessage(nameCheck.error.value) : null)) : null">
          <Input v-model="restoreName" mono autocomplete="off" maxlength="63" />
        </Field>
      </div>
      <HelperServerPicker v-model="restoreServer" :servers="restoreHelpers.data.value" :loading="restoreHelpers.isFetching.value && !restoreHelpers.data.value" label="Run it from" />
      <div class="mt-3 flex gap-2">
        <Button :disabled="!restoreCluster || !restoreServer || !nameOk" :loading="restoreTo.isPending.value" @click="restoreTo.mutate()">
          <History class="size-4" />Restore into {{ restoreName.trim() || '…' }}
        </Button>
        <Button variant="ghost" @click="restoring = null">Cancel</Button>
      </div>
      <p v-if="restoreTo.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(restoreTo.error.value) }}</p>
    </template>
  </Modal>

  <TaskModal v-model:task-id="openTaskId" @finished="q.refetch()" />
</template>
