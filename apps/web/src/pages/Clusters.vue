<script setup lang="ts">
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {useRouter} from 'vue-router'
import {Plus, ChevronRight, Database, Archive, HardDriveDownload} from 'lucide-vue-next'
import ClusterUsage from '@/components/ClusterUsage.vue'
import DatabaseMoveDialog from '@/components/DatabaseMoveDialog.vue'
import BackupList from '@/components/BackupList.vue'
import TaskModal from '@/components/TaskModal.vue'
import HelperServerPicker from '@/components/HelperServerPicker.vue'
import RangeSwitch from '@/components/RangeSwitch.vue'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'
import Modal from '@/components/ui/Modal.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'
import ProviderAccountTabs from '@/components/ProviderAccountTabs.vue'
import SearchBox from '@/components/SearchBox.vue'
import {matches, useSearchParam} from '@/lib/search'

const qc = useQueryClient()
const clusters = useQuery({queryKey: ['clusters.list'], queryFn: () => trpc.clusters.list.query()})
const expanded = ref<string | null>(null)
// The search matches a cluster itself, or a client whose database is on it; inside an open cluster it also narrows
// the databases (unless it matched the cluster itself).
const search = useSearchParam()
const deployments = useQuery({queryKey: ['deployments.list'], queryFn: () => trpc.deployments.list.query()})
const clusterSelf = (c: {name: string; host: string; adminUser: string; providerId: string | null}) =>
  matches(search.value, c.name, c.host, c.adminUser, accountName(c.providerId))
const shownClusters = computed(() =>
  (clusters.data.value ?? []).filter(
    (c) =>
      clusterSelf(c) ||
      (deployments.data.value ?? []).some((d) => d.clusterName === c.name && matches(search.value, d.codename, d.displayName, d.databaseName)),
  ),
)
const shownDbs = computed(() => {
  const all = inspect.data.value?.databases ?? []
  const c = clusters.data.value?.find((x) => x.id === expanded.value)
  if (!c || clusterSelf(c)) return all
  return all.filter((d) => matches(search.value, d.name, d.owner, d.client?.codename))
})
const usageHours = ref<6 | 24 | 168 | 720>(24)
const inspect = useQuery({
  queryKey: computed(() => ['clusters.inspect', expanded.value]),
  queryFn: () => trpc.clusters.inspect.query({id: expanded.value!}),
  enabled: computed(() => !!expanded.value),
  retry: false,
})

// Add form: plain Postgres defaults, or pre-filled from a DigitalOcean managed database (port 25060, defaultdb, doadmin).
const adding = ref(false)
const blank = () => ({name: '', host: '', port: 5432, database: 'postgres', adminUser: 'postgres', password: '', externalId: ''})
const form = ref(blank())
watch(adding, (v) => v && (form.value = blank()))
// Also names each cluster's DigitalOcean account in the list.
const providers = useQuery({queryKey: ['providers.list'], queryFn: () => trpc.providers.list.query()})
const accountName = (id: string | null) => (id ? (providers.data.value?.find((p) => p.id === id)?.name ?? null) : null)
const accountId = ref('')
const doProvider = computed(() => providers.data.value?.find((p) => p.id === accountId.value))
// A cluster picked from one account isn't kept when another account is shown.
watch(accountId, () => {
  if (form.value.externalId) form.value = blank()
})
const doDbs = useQuery({
  queryKey: computed(() => ['providers.databases', doProvider.value?.id]),
  queryFn: () => trpc.providers.databases.query({id: doProvider.value!.id}),
  enabled: computed(() => adding.value && !!doProvider.value),
})
function pick(d: {id: string; name: string; host: string; port: number; user: string; database: string}) {
  form.value = {...form.value, name: d.name, host: d.host, port: d.port, adminUser: d.user, database: d.database, externalId: d.id}
}

const create = useMutation({
  mutationFn: () =>
    trpc.clusters.create.mutate({
      name: form.value.name.trim(),
      host: form.value.host.trim(),
      port: Number(form.value.port),
      database: form.value.database.trim(),
      adminUser: form.value.adminUser.trim(),
      password: form.value.password,
      sslMode: 'require',
      ...(form.value.externalId ? {externalId: form.value.externalId, providerId: doProvider.value?.id} : {}),
    }),
  onSuccess: () => {
    adding.value = false
    qc.invalidateQueries({queryKey: ['clusters.list']})
  },
})

const removing = ref<{id: string; name: string} | null>(null)
const removeOpen = computed({get: () => !!removing.value, set: (v) => !v && (removing.value = null)})
// Moving a client's database off (or within) this cluster: the same dialog as on the client's page, whose task log it
// then opens.
const router = useRouter()
const moving = ref<{deploymentId: string; codename: string} | null>(null)
const moveOpen = computed({get: () => !!moving.value, set: (v) => !v && (moving.value = null)})
function moveStarted(r: {taskId: string}) {
  const codename = moving.value?.codename
  moving.value = null
  if (codename) router.push({name: 'deployment', params: {codename}, query: {task: r.taskId}})
}

// ---- backups of one database: its list, and backing it up now (as its client's if it has one)
const listing = ref<{clusterId: string; database: string} | null>(null)
const listOpen = computed({get: () => !!listing.value, set: (v) => !v && (listing.value = null)})
const dbBackups = useQuery({
  queryKey: computed(() => ['backups.list', 'db', listing.value?.clusterId, listing.value?.database]),
  queryFn: () => trpc.backups.list.query({clusterId: listing.value!.clusterId, database: listing.value!.database}),
  enabled: computed(() => !!listing.value),
})
const backingUp = ref<{clusterId: string; database: string; codename: string | null} | null>(null)
const backupOpen = computed({get: () => !!backingUp.value, set: (v) => !v && (backingUp.value = null)})
const backupWhy = ref('')
const backupServer = ref('')
// Only a database no client uses needs a server picked; a client's is backed up on its own server.
const helpers = useQuery({
  queryKey: ['clusters.helpers'],
  queryFn: () => trpc.clusters.helpers.query(),
  enabled: computed(() => !!backingUp.value && !backingUp.value.codename),
})
function askBackup(clusterId: string, d: {name: string; client: {codename: string} | null}) {
  backingUp.value = {clusterId, database: d.name, codename: d.client?.codename ?? null}
  backupWhy.value = ''
  backupServer.value = ''
  backupNow.reset()
  if (!d.client) helpers.refetch()
}
const openTaskId = ref<string | null>(null)
const backupNow = useMutation({
  mutationFn: () => trpc.clusters.backup.mutate({id: backingUp.value!.clusterId, database: backingUp.value!.database, description: backupWhy.value.trim(), ...(backingUp.value!.codename ? {} : {serverId: backupServer.value})}),
  onSuccess: (r) => {
    backingUp.value = null
    qc.invalidateQueries({queryKey: ['backups.list']})
    // A client's backup shows on its page with the rest of its tasks; any other in the task window here.
    if (r.codename) router.push({name: 'deployment', params: {codename: r.codename}, query: {task: r.taskId}})
    else openTaskId.value = r.taskId
  },
})
// ---- several databases backed up one after the other, from a cloud server picked here
const picked = ref(new Set<string>())
watch(expanded, () => (picked.value = new Set()))
const pickable = computed(() => shownDbs.value.map((d) => d.name))
const allPicked = computed(() => pickable.value.length > 0 && pickable.value.every((n) => picked.value.has(n)))
const pickedDbs = computed(() => (inspect.data.value?.databases ?? []).filter((d) => picked.value.has(d.name)))
const pickedSize = computed(() => pickedDbs.value.reduce((n, d) => n + (d.sizeBytes ?? 0), 0))
function togglePick(name: string) {
  const s = new Set(picked.value)
  if (s.has(name)) s.delete(name)
  else s.add(name)
  picked.value = s
}
function toggleAllPicked() {
  picked.value = allPicked.value ? new Set() : new Set(pickable.value)
}
const bulkOpen = ref(false)
const bulkWhy = ref('')
const bulkServer = ref('')
const bulkHelpers = useQuery({queryKey: ['clusters.helpers', 'bulk'], queryFn: () => trpc.clusters.helpers.query(), enabled: bulkOpen})
function askBulk() {
  bulkWhy.value = ''
  bulkServer.value = ''
  bulkBackup.reset()
  bulkOpen.value = true
  bulkHelpers.refetch()
}
const bulkBackup = useMutation({
  mutationFn: () =>
    trpc.clusters.backupMany.mutate({id: expanded.value!, databases: pickedDbs.value.map((d) => d.name), serverId: bulkServer.value, description: bulkWhy.value.trim()}),
  onSuccess: (r) => {
    bulkOpen.value = false
    picked.value = new Set()
    openTaskId.value = r.taskId
  },
})

function backupFinished() {
  qc.invalidateQueries({queryKey: ['clusters.inspect']})
  qc.invalidateQueries({queryKey: ['backups.list']})
}

const remove = useMutation({
  mutationFn: (id: string) => trpc.clusters.remove.mutate({id}),
  onSuccess: () => {
    removing.value = null
    qc.invalidateQueries({queryKey: ['clusters.list']})
  },
})
</script>

<template>
  <PageHeader title="DB clusters" description="Postgres clusters shared by many deployments. A deployment's database can live on any cluster, whichever server runs its backend.">
    <Button @click="adding = true"><Plus class="size-4" />Add cluster</Button>
  </PageHeader>

  <div v-if="clusters.data.value?.length" class="mb-4"><SearchBox v-model="search" placeholder="Search clusters, deployments, databases" /></div>
  <Card flush>
    <p v-if="clusters.data.value?.length && !shownClusters.length" class="px-4 py-3 text-sm text-fg-muted">No cluster matches "{{ search }}".</p>
    <Empty v-if="clusters.data.value?.length === 0" title="No clusters yet" body="Managed Postgres clusters (DigitalOcean's, or any Postgres reachable from your cloud servers) that deployments can keep their databases on. Apps on a local server use that server's own Postgres instead." />
    <div v-for="c in shownClusters" :key="c.id" class="border-b border-border last:border-0">
      <div class="flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-muted/60" @click="expanded = expanded === c.id ? null : c.id">
        <ChevronRight :class="['size-4 text-fg-muted transition-transform', expanded === c.id && 'rotate-90']" />
        <span class="font-medium">{{ c.name }}</span>
        <span v-if="accountName(c.providerId)" class="rounded-md bg-muted px-2 py-0.5 text-xs">{{ accountName(c.providerId) }}</span>
        <span v-else class="text-xs text-fg-muted" title="Found again in whichever account has it the next time the dashboard needs it">no account linked</span>
        <span class="font-mono text-xs text-fg-muted">{{ c.adminUser }}@{{ c.host }}:{{ c.port }}</span>
        <Badge class="ml-auto">ssl {{ c.sslMode }}</Badge>
        <Button size="sm" variant="ghost" @click.stop="removing = c">Remove</Button>
      </div>
      <div v-if="expanded === c.id" class="border-t border-border bg-bg/50 px-4 py-3">
        <div class="mb-4">
          <div class="mb-2 flex items-center justify-between">
            <p class="text-xs font-medium text-fg-muted">Usage over time</p>
            <RangeSwitch v-model="usageHours" />
          </div>
          <ClusterUsage :cluster-id="c.id" :name="c.name" :hours="usageHours" />
          <RouterLink :to="{name: 'errors', query: {cluster: c.id}}" class="mt-2 inline-block text-xs underline">Slow queries on this cluster</RouterLink>
        </div>
        <p v-if="inspect.isLoading.value" class="text-sm text-fg-muted">Connecting…</p>
        <p v-else-if="inspect.error.value" class="text-sm text-bad">{{ errorMessage(inspect.error.value) }}</p>
        <template v-else-if="inspect.data.value">
          <p class="mb-3 text-xs text-fg-muted">
            {{ inspect.data.value.version.split(' on ')[0] }} ·
            <span
              :class="inspect.data.value.connections.used / inspect.data.value.connections.usable > 0.8 && 'font-medium text-bad'"
              :title="`Read from the cluster now. Deployments can have ${inspect.data.value.connections.usable} of its ${inspect.data.value.connections.max} connections; the rest are kept for the provider's admin. Postgres's own processes don't take any.`"
            >
              {{ inspect.data.value.connections.used }} of {{ inspect.data.value.connections.usable }} connections open ({{ inspect.data.value.connections.active }} busy)
            </span>
          </p>
          <div class="mb-2 flex min-h-8 flex-wrap items-center gap-3 text-sm">
            <template v-if="pickedDbs.length">
              <span class="text-fg-muted">{{ pickedDbs.length }} selected · {{ bytes(pickedSize) }}</span>
              <Button size="sm" @click="askBulk"><HardDriveDownload class="size-3.5" />Back up selected</Button>
              <Button size="sm" variant="ghost" @click="picked = new Set()">Clear</Button>
            </template>
            <span v-else class="text-xs text-fg-muted">Tick databases to back them up one after the other.</span>
          </div>
          <table class="w-full text-sm">
            <thead class="text-left text-xs text-fg-muted">
              <tr>
                <th class="w-7 py-1"><input type="checkbox" :checked="allPicked" :disabled="!pickable.length" title="Select all" @change="toggleAllPicked" /></th>
                <th class="py-1 font-medium">Database</th>
                <th class="py-1 font-medium">Owner</th>
                <th class="py-1 text-right font-medium">Size</th>
                <th class="py-1 text-right font-medium">Connections</th>
                <th class="py-1 pl-4 font-medium">Deployment</th>
                <th class="py-1"></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="d in shownDbs" :key="d.name" class="border-t border-border">
                <td class="py-1.5"><input type="checkbox" :checked="picked.has(d.name)" @change="togglePick(d.name)" /></td>
                <td class="py-1.5 font-mono text-xs">{{ d.name }}</td>
                <td class="py-1.5 text-xs text-fg-muted">{{ d.owner }}</td>
                <td class="tabular py-1.5 text-right">{{ bytes(d.sizeBytes) }}</td>
                <td class="tabular py-1.5 text-right">{{ d.connections }}</td>
                <td class="py-1.5 pl-4 text-xs">
                  <RouterLink v-if="d.client" :to="{name: 'deployment', params: {codename: d.client.codename}}" class="underline">{{ d.client.codename }}</RouterLink>
                  <span v-else class="text-fg-muted">—</span>
                </td>
                <td class="py-1 text-right whitespace-nowrap">
                  <Button
                    size="sm"
                    variant="ghost"
                    :disabled="!d.backups.count"
                    :title="d.backups.count ? `Last one ${ago(d.backups.last)}` : 'No backups of this database yet'"
                    @click="listing = {clusterId: c.id, database: d.name}"
                  >
                    <Archive class="size-3.5" />Backups <span class="tabular text-fg-muted">{{ d.backups.count }}</span>
                  </Button>
                  <Button size="sm" variant="ghost" :title="d.client ? `Backs it up as ${d.client.codename}'s, like from its page` : 'Backs it up as the cluster admin, from a cloud server you pick'" @click="askBackup(c.id, d)">
                    <HardDriveDownload class="size-3.5" />Back up
                  </Button>
                  <Button v-if="d.client" size="sm" variant="secondary" @click="moving = d.client"><Database class="size-3.5" />Move</Button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>
      </div>
    </div>
  </Card>

  <Modal v-model:open="adding" title="Add a DB cluster" wide>
    <form class="space-y-4" @submit.prevent="create.mutate()">
      <ProviderAccountTabs v-model="accountId" :providers="providers.data.value" />
      <p v-if="doDbs.error.value" class="text-xs text-bad">{{ errorMessage(doDbs.error.value) }}</p>
      <p v-else-if="doDbs.data.value && !doDbs.data.value.length" class="text-xs text-fg-muted">{{ doProvider?.name }} has no PostgreSQL clusters.</p>
      <div v-if="doDbs.data.value?.length" class="space-y-1.5">
        <p class="text-xs font-medium text-fg-muted">Pick a managed database from {{ doProvider?.name }}</p>
        <div class="rounded-md border border-border">
          <button
            v-for="d in doDbs.data.value"
            :key="d.id"
            type="button"
            :disabled="d.registered"
            :class="['flex w-full justify-between border-b border-border px-3 py-2 text-left text-sm last:border-0', d.registered ? 'opacity-50' : 'hover:bg-muted', form.externalId === d.id && 'bg-muted']"
            @click="pick(d)"
          >
            <span class="font-medium">{{ d.name }}</span>
            <span class="text-xs text-fg-muted">PG {{ d.version }} · {{ d.region }} · {{ d.nodes }} node(s) <Badge v-if="d.registered">added</Badge></span>
          </button>
        </div>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <Field label="Name"><Input v-model="form.name" placeholder="main-db" /></Field>
        <Field label="Maintenance database"><Input v-model="form.database" mono /></Field>
        <Field label="Host"><Input v-model="form.host" mono /></Field>
        <Field label="Port"><Input v-model="form.port" type="number" mono /></Field>
        <Field label="Admin user"><Input v-model="form.adminUser" mono /></Field>
        <Field label="Admin password" hint="DigitalOcean only shows it in the cluster's connection details."><Input v-model="form.password" type="password" autocomplete="off" /></Field>
      </div>
      <p v-if="create.error.value" class="text-sm text-bad">{{ errorMessage(create.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="adding = false">Cancel</Button>
        <Button type="submit" :loading="create.isPending.value">Add cluster</Button>
      </div>
    </form>
  </Modal>

  <DatabaseMoveDialog v-if="moving" v-model:open="moveOpen" :deployment-id="moving.deploymentId" :codename="moving.codename" @started="moveStarted" />

  <Modal v-model:open="listOpen" :title="`Backups of ${listing?.database}`" description="Its backups in the bucket, newest first. Restore a deployment's from its own page." xwide>
    <div class="-mx-5 -mb-5 border-t border-border">
      <p v-if="dbBackups.isLoading.value" class="px-4 py-3 text-sm text-fg-muted">Loading…</p>
      <BackupList v-else :backups="dbBackups.data.value ?? []" show-client />
    </div>
  </Modal>

  <Modal
    v-model:open="backupOpen"
    :title="`Back up ${backingUp?.database}`"
    :description="backingUp?.codename ? `It's ${backingUp.codename}'s database, so it's backed up as the deployment's and listed on its page too. Say why this backup is being made.` : 'No deployment uses it, so the cluster admin dumps it into the backup bucket from the cloud server you pick. Say why this backup is being made.'"
  >
    <form @submit.prevent="backupNow.mutate()">
      <HelperServerPicker
        v-if="backingUp && !backingUp.codename"
        v-model="backupServer"
        :servers="helpers.data.value"
        :loading="helpers.isFetching.value && !helpers.data.value"
        label="Run it from"
      />
      <Input v-model="backupWhy" placeholder="e.g. Before dropping the old copy" autocomplete="off" maxlength="500" />
      <div class="mt-3 flex gap-2">
        <Button type="submit" :disabled="backupWhy.trim().length < 3 || (!backingUp?.codename && !backupServer)" :loading="backupNow.isPending.value">Back up now</Button>
        <Button type="button" variant="ghost" @click="backingUp = null">Cancel</Button>
      </div>
      <p v-if="backupNow.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(backupNow.error.value) }}</p>
    </form>
  </Modal>

  <Modal v-model:open="bulkOpen" :title="`Back up ${pickedDbs.length} database${pickedDbs.length === 1 ? '' : 's'}`" description="One after the other, from the cloud server you pick, in one task. A deployment's database is backed up as the deployment's (listed on its page); any other as the cluster admin. One that fails doesn't stop the rest." wide>
    <form @submit.prevent="bulkBackup.mutate()">
      <ul class="mb-3 max-h-40 space-y-0.5 overflow-y-auto rounded-md border border-border p-2 text-sm">
        <li v-for="d in pickedDbs" :key="d.name" class="flex justify-between gap-3">
          <span class="font-mono text-xs">{{ d.name }}<span v-if="d.client" class="ml-2 font-sans text-fg-muted">{{ d.client.codename }}</span></span>
          <span class="tabular text-xs text-fg-muted">{{ bytes(d.sizeBytes) }}</span>
        </li>
      </ul>
      <HelperServerPicker v-model="bulkServer" :servers="bulkHelpers.data.value" :loading="bulkHelpers.isFetching.value && !bulkHelpers.data.value" label="Run them from" />
      <Field label="Why"><Input v-model="bulkWhy" placeholder="e.g. Before the cluster upgrade" autocomplete="off" maxlength="500" /></Field>
      <div class="mt-3 flex gap-2">
        <Button type="submit" :disabled="bulkWhy.trim().length < 3 || !bulkServer || !pickedDbs.length" :loading="bulkBackup.isPending.value">Back up {{ pickedDbs.length }}</Button>
        <Button type="button" variant="ghost" @click="bulkOpen = false">Cancel</Button>
      </div>
      <p v-if="bulkBackup.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(bulkBackup.error.value) }}</p>
    </form>
  </Modal>

  <TaskModal v-model:task-id="openTaskId" @finished="backupFinished" />

  <Modal v-model:open="removeOpen" :title="`Remove ${removing?.name}?`" description="Removes it from the dashboard and deletes the stored password. The cluster and its databases are not touched.">
    <div class="flex justify-end gap-2">
      <Button variant="secondary" @click="removing = null">Cancel</Button>
      <Button variant="danger" :loading="remove.isPending.value" @click="removing && remove.mutate(removing.id)">Remove</Button>
    </div>
  </Modal>
</template>
