<script setup lang="ts">
// One client's deployment: health, components with deploy/restart/stop, tasks, settings, and removal.
import {computed, reactive, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {ExternalLink, Eye, EyeOff, Pencil, Play, RotateCw, Square, Trash2, Rocket, Undo2, Truck, ScrollText} from 'lucide-vue-next'
import {openLog} from '@/lib/logs'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes, duration} from '@/lib/format'
import {taskLabel, taskTone} from '@/lib/tasks'
import {useComponentVersions} from '@/lib/versions'
import VersionChanges from '@/components/VersionChanges.vue'
import PageHeader from '@/components/PageHeader.vue'
import TaskModal from '@/components/TaskModal.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'
import BackupList from '@/components/BackupList.vue'
import LocalDatabases from '@/components/LocalDatabases.vue'
import DatabaseMove from '@/components/DatabaseMove.vue'
import MigrationPanel from '@/components/MigrationPanel.vue'
import LanAccessPanel from '@/components/LanAccessPanel.vue'
import DomainList from '@/components/DomainList.vue'
import DnsPropagation from '@/components/DnsPropagation.vue'
import ErrorHistory from '@/components/ErrorHistory.vue'
import ReportSeeds from '@/components/ReportSeeds.vue'
import RequestUsage from '@/components/RequestUsage.vue'
import NewAppDeployment from '@/components/NewAppDeployment.vue'
import SettingValueInput from '@/components/SettingValueInput.vue'
import {isRegionKey, REGION_KEYS} from '@/lib/region'

const props = defineProps<{codename: string}>()
const route = useRoute()
const router = useRouter()
const qc = useQueryClient()

// Rename: only the display name. The codename stays (it's in the hostnames, containers, databases and tunnel).
const renaming = ref(false)
const newName = ref('')
const rename = useMutation({
  mutationFn: () => trpc.deployments.rename.mutate({codename: props.codename, displayName: newName.value.trim()}),
  onSuccess: () => {
    renaming.value = false
    void qc.invalidateQueries({queryKey: ['deployments.get', props.codename]})
    void qc.invalidateQueries({queryKey: ['deployments.list']})
  },
})
function openRename(current: string) {
  newName.value = current
  rename.reset()
  renaming.value = true
}

const busy = ref(false) // a task is running; set from `tasks` below
// Where to go once a task that removes this client finishes (a delete, or cancelling its migration).
const removing = ref<string | null>(null)
// Which of the client's apps this page shows (?app=lpr); VEC when left out.
const appKey = computed(() => (typeof route.query.app === 'string' ? route.query.app : undefined))
const appQuery = computed(() => (appKey.value ? {app: appKey.value} : {}))
const d = useQuery({
  queryKey: computed(() => ['deployments.get', props.codename, appKey.value]),
  queryFn: () => trpc.deployments.get.query({codename: props.codename, app: appKey.value}),
  // Not while it's being removed: it disappears at the end of that task, and the page leaves once it's done.
  refetchInterval: (): number | false => (removing.value ? false : busy.value ? 3000 : 30_000),
  retry: false,
})
const tasks = useQuery({
  queryKey: computed(() => ['deployments.tasks', d.data.value?.id]),
  queryFn: () => trpc.deployments.tasks.query({id: d.data.value!.id}),
  enabled: computed(() => !!d.data.value),
  refetchInterval: (q) => (q.state.data?.some((t) => t.status === 'running') ? 2000 : 20_000),
})
const running = computed(() => tasks.data.value?.find((t) => t.status === 'running') ?? null)
watch(running, (r) => (busy.value = !!r))
const health = useQuery({
  queryKey: computed(() => ['deployments.health', d.data.value?.id]),
  queryFn: () => trpc.deployments.health.query({id: d.data.value!.id}),
  enabled: computed(() => !!d.data.value?.components.some((c) => c.version)),
  refetchInterval: 30_000,
})
const versions = useComponentVersions(() => [
  ...(d.data.value?.components.filter((c) => c.deployable).map((c) => c.key) ?? []),
  ...(d.data.value?.addable.map((c) => c.key) ?? []),
])
const versionsOf = (key: string) => versions.data.value?.[key]?.versions ?? []

function reload() {
  qc.invalidateQueries({queryKey: ['deployments.get', props.codename]})
  qc.invalidateQueries({queryKey: ['deployments.tasks']})
  qc.invalidateQueries({queryKey: ['deployments.health']})
  qc.invalidateQueries({queryKey: ['deployments.settings']})
  qc.invalidateQueries({queryKey: ['backups.list']})
  qc.invalidateQueries({queryKey: ['migrations.get']})
  qc.invalidateQueries({queryKey: ['lan.get']})
  qc.invalidateQueries({queryKey: ['domains.list']})
  qc.invalidateQueries({queryKey: ['deployments.reportSeeds']})
}

// ---- tasks
const openTaskId = ref<string | null>(typeof route.query.task === 'string' ? route.query.task : null)
watch(openTaskId, (v) => {
  if (!v && route.query.task) router.replace({query: appQuery.value})
})
function started(r: {taskId: string}) {
  openTaskId.value = r.taskId
  reload()
}
function taskFinished() {
  if (removing.value) {
    // The client is gone: leave without reloading it, so its page doesn't fail to load on the way out.
    const to = removing.value
    removing.value = null
    void router.push(to).then(() => {
      qc.removeQueries({queryKey: ['deployments.get', props.codename]})
      void qc.invalidateQueries({queryKey: ['deployments.list']})
    })
    return
  }
  reload()
}

// ---- component actions
const pick = reactive<Record<string, string>>({})
// A component that never got deployed, or that can be added, starts with its newest version picked.
watch(
  () => [d.data.value, versions.data.value] as const,
  ([dep, vs]) => {
    if (!dep || !vs) return
    for (const c of [...dep.components.filter((c) => c.deployable && !c.version), ...dep.addable]) {
      const newest = vs[c.key]?.versions[0]
      if (newest && !pick[c.key]) pick[c.key] = newest
    }
  },
  {immediate: true},
)
const deploy = useMutation({
  mutationFn: (c: {key: string}) => trpc.deployments.deploy.mutate({id: d.data.value!.id, component: c.key, version: pick[c.key]!}),
  onSuccess: started,
})
const action = useMutation({
  mutationFn: (a: {key: string; action: 'restart' | 'stop' | 'start'}) =>
    trpc.deployments.action.mutate({id: d.data.value!.id, component: a.key, action: a.action}),
  onSuccess: started,
})
const reprovision = useMutation({
  mutationFn: () =>
    trpc.deployments.reprovision.mutate({
      id: d.data.value!.id,
      versions: Object.fromEntries(d.data.value!.components.filter((c) => c.deployable && pick[c.key]).map((c) => [c.key, pick[c.key]!])),
    }),
  onSuccess: started,
})
const add = useMutation({
  mutationFn: (key: string) => trpc.deployments.addComponent.mutate({id: d.data.value!.id, component: key, version: pick[key]!}),
  onSuccess: started,
})
const rollingBack = ref<{key: string; name: string; kind: string; version: string | null; previousVersion: string | null} | null>(null)
const rollbackOpen = computed({
  get: () => !!rollingBack.value,
  set: (v) => {
    if (!v) rollingBack.value = null
  },
})
const rollback = useMutation({
  mutationFn: () => trpc.deployments.rollback.mutate({id: d.data.value!.id, component: rollingBack.value!.key}),
  onSuccess: (r) => {
    rollingBack.value = null
    started(r)
  },
})
// ---- update to latest: several components at once, in one task
const latestOpen = ref(false)
const latestPick = reactive<Record<string, boolean>>({})
/** Deployed components the dashboard can deploy, each with the newest published version. */
const latestRows = computed(() =>
  (d.data.value?.components ?? [])
    .filter((c) => c.deployable && c.version)
    .map((c) => ({key: c.key, name: c.name, kind: c.kind, version: c.version!, latest: versionsOf(c.key)[0] ?? null, error: versions.data.value?.[c.key]?.error ?? null})),
)
const latestChosen = computed(() => latestRows.value.filter((r) => r.latest && r.latest !== r.version && latestPick[r.key]))
function openLatest() {
  for (const k of Object.keys(latestPick)) delete latestPick[k]
  for (const r of latestRows.value) latestPick[r.key] = !!r.latest && r.latest !== r.version
  updateLatest.reset()
  latestOpen.value = true
}
const updateLatest = useMutation({
  mutationFn: () =>
    trpc.deployments.deployMany.mutate({id: d.data.value!.id, components: latestChosen.value.map((r) => ({component: r.key, version: r.latest!}))}),
  onSuccess: (r) => {
    latestOpen.value = false
    started(r)
  },
})

const actionError = computed(() => deploy.error.value ?? action.error.value ?? reprovision.error.value ?? add.error.value)
const frontendHealth = (key: string) => health.data.value?.frontends.find((f) => f.key === key) ?? null
const live = (key: string) => d.data.value?.containers.find((c) => c.component === key && c.live) ?? null
const neverDeployed = computed(() => !!d.data.value && d.data.value.components.every((c) => !c.version))
/** VEC's deployment (with its backups, migrations, report seeds and so on), or another app's. */
const vec = computed(() => d.data.value?.app.vec ?? true)
/** Containers the dashboard can restart, stop and start, and show the live log of. */
const isContainer = (kind: string) => kind === 'api' || kind === 'service' || kind === 'worker'
const addAppOpen = ref(false)

const statusTone = (s: string) =>
  s === 'healthy' ? 'ok' : s === 'failed' ? 'bad' : s === 'stopped' ? 'neutral' : 'warn'

// ---- settings
const settings = useQuery({
  queryKey: computed(() => ['deployments.settings', d.data.value?.id]),
  queryFn: () => trpc.deployments.settings.query({id: d.data.value!.id}),
  enabled: computed(() => !!d.data.value),
})
const revealed = ref<Record<string, string>>({})
const reveal = useMutation({
  mutationFn: (key: string) => trpc.deployments.revealSetting.mutate({id: d.data.value!.id, key}),
  onSuccess: (r, key) => (revealed.value[key] = r.value),
})
const editing = ref<{key: string; value: string; secret: boolean} | null>(null)
const saveSetting = useMutation({
  mutationFn: () =>
    trpc.deployments.setSetting.mutate({
      id: d.data.value!.id,
      key: editing.value!.key.trim(),
      value: editing.value!.value,
      secret: isRegionKey(editing.value!.key) ? false : editing.value!.secret,
    }),
  onSuccess: () => {
    delete revealed.value[editing.value!.key]
    editing.value = null
    qc.invalidateQueries({queryKey: ['deployments.settings']})
  },
})
const removeSetting = useMutation({
  mutationFn: (key: string) => trpc.deployments.removeSetting.mutate({id: d.data.value!.id, key}),
  onSuccess: () => qc.invalidateQueries({queryKey: ['deployments.settings']}),
})

// ---- backups
const backups = useQuery({
  queryKey: computed(() => ['backups.list', d.data.value?.id]),
  queryFn: () => trpc.backups.list.query({deploymentId: d.data.value!.id}),
  enabled: computed(() => !!d.data.value),
  refetchInterval: (q) => (q.state.data?.some((b) => b.status === 'running') ? 3000 : false),
})
const backupOpen = ref(false)
const backupWhy = ref('')
const backupNow = useMutation({
  mutationFn: () => trpc.backups.create.mutate({deploymentId: d.data.value!.id, description: backupWhy.value.trim()}),
  onSuccess: (r) => {
    backupOpen.value = false
    started(r)
  },
})

// ---- removing an optional component (a frontend such as the inventory assistant)
const removingComponent = ref<{key: string; name: string; hostnames: string[]} | null>(null)
const removeComponentConfirm = ref('')
const removeComponentM = useMutation({
  mutationFn: () => trpc.deployments.removeComponent.mutate({id: d.data.value!.id, component: removingComponent.value!.key, confirm: removeComponentConfirm.value.trim()}),
  onSuccess: (r) => {
    removingComponent.value = null
    started(r)
  },
})

const setAutoBackup = useMutation({
  mutationFn: (on: boolean) => trpc.deployments.setAutoBackup.mutate({id: d.data.value!.id, on}),
  onSuccess: () => qc.invalidateQueries({queryKey: ['deployments.get']}),
})

// ---- pinned: left out of rollouts
const setPinned = useMutation({
  mutationFn: (pinned: boolean) => trpc.deployments.setPinned.mutate({id: d.data.value!.id, pinned}),
  onSettled: reload,
})

const setWave = useMutation({
  mutationFn: (wave: number) => trpc.deployments.setRolloutWave.mutate({id: d.data.value!.id, wave}),
  onSettled: reload,
})

// ---- moving to another server
const moveOpen = ref(false)
const moveTo = ref('')
const moveConfirm = ref('')
const moveTargets = useQuery({
  queryKey: computed(() => ['deployments.moveTargets', d.data.value?.id]),
  queryFn: () => trpc.deployments.moveTargets.query({id: d.data.value!.id}),
  enabled: computed(() => moveOpen.value && !!d.data.value),
})
const moveTarget = computed(() => moveTargets.data.value?.find((t) => t.id === moveTo.value) ?? null)
const move = useMutation({
  mutationFn: () => trpc.deployments.move.mutate({id: d.data.value!.id, serverId: moveTo.value, confirm: moveConfirm.value}),
  onSuccess: (r) => {
    moveOpen.value = false
    started(r)
  },
})
function openMove() {
  moveOpen.value = true
  moveTo.value = ''
  moveConfirm.value = ''
  move.reset()
}

// ---- removal
const deleteOpen = ref(false)
const confirmText = ref('')
const remove = useMutation({
  mutationFn: () => trpc.deployments.remove.mutate({id: d.data.value!.id, confirm: confirmText.value}),
  onSuccess: (r) => {
    deleteOpen.value = false
    removing.value = '/clients'
    started(r)
  },
})

// Its migration from pm2, if any (the panel loads the same query): dismissed once finished, it moves to the bottom.
const migration = useQuery({
  queryKey: computed(() => ['migrations.get', d.data.value?.id]),
  queryFn: () => trpc.migrations.get.query({deploymentId: d.data.value!.id}),
  enabled: computed(() => !!d.data.value),
})
const migrationDismissed = computed(() => migration.data.value?.stage === 'live' && !!migration.data.value.dismissedAt)

// What it takes on its server: memory, its own files, its database.
const usage = useQuery({
  queryKey: computed(() => ['deployments.usage', d.data.value?.id]),
  queryFn: () => trpc.deployments.usage.query({id: d.data.value!.id}),
  enabled: computed(() => !!d.data.value),
  refetchInterval: 60_000,
})

const h = computed(() => (health.data.value?.body ?? null) as null | {
  status?: string
  version?: string
  commit?: string
  uptimeSeconds?: number
  migrations?: {applied?: number; pending?: number}
})
</script>

<template>
  <!-- A failed refresh keeps the page as it was; only a first load that fails shows the error. -->
  <p v-if="d.error.value && !d.data.value" class="text-sm text-bad">{{ errorMessage(d.error.value) }}</p>
  <template v-else-if="d.data.value">
    <p v-if="d.error.value" class="mb-3 text-xs text-warn">Couldn't refresh: {{ errorMessage(d.error.value) }}. Showing the last loaded state.</p>
    <PageHeader :title="d.data.value.client.displayName" :description="`${d.data.value.client.codename} · created ${ago(d.data.value.createdAt)}`">
      <template #crumbs><RouterLink to="/clients" class="text-xs text-fg-muted hover:text-fg">Clients /</RouterLink></template>
      <Badge :tone="statusTone(d.data.value.status)">{{ d.data.value.status }}</Badge>
      <Button
        v-if="!neverDeployed"
        variant="secondary"
        size="sm"
        title="Update several components to their newest versions at once"
        :disabled="!!running || !d.data.value.server.online"
        @click="openLatest"
      >
        <Rocket class="size-3.5" />Update to latest
      </Button>
      <Button variant="secondary" size="sm" title="Deploy another app for this client" @click="addAppOpen = true">Add app</Button>
      <Button variant="secondary" size="icon" aria-label="Rename" title="Rename" @click="openRename(d.data.value.client.displayName)"><Pencil class="size-4" /></Button>
    </PageHeader>
    <Modal v-model:open="renaming" title="Rename client" :description="`The display name only. The codename ${d.data.value.client.codename} stays, with its addresses, containers and databases.`">
      <form class="space-y-4" @submit.prevent="rename.mutate()">
        <Input v-model="newName" aria-label="Display name" />
        <p v-if="rename.error.value" class="text-sm text-bad">{{ errorMessage(rename.error.value) }}</p>
        <div class="flex justify-end gap-2">
          <Button variant="secondary" @click="renaming = false">Cancel</Button>
          <Button type="submit" :loading="rename.isPending.value" :disabled="!newName.trim()">Save</Button>
        </div>
      </form>
    </Modal>

    <Modal v-model:open="latestOpen" title="Update to latest" :description="`${d.data.value.client.codename}'s ${d.data.value.app.name} components. The ones you tick deploy one after another in one task; if one fails, the ones after it aren't touched.`">
      <p v-if="versions.isLoading.value" class="text-sm text-fg-muted">Looking up the newest versions…</p>
      <ul v-else class="divide-y divide-border rounded-md border border-border">
        <li v-for="r in latestRows" :key="r.key">
          <label class="flex items-center gap-3 px-3 py-2 text-sm" :class="!r.latest || r.latest === r.version ? 'text-fg-muted' : 'cursor-pointer'">
            <input v-model="latestPick[r.key]" type="checkbox" class="size-4" :disabled="!r.latest || r.latest === r.version" />
            <span class="font-medium">{{ r.name }}</span>
            <span class="ml-auto font-mono text-xs">
              <template v-if="r.error"><span class="text-bad">can't list versions</span></template>
              <template v-else-if="!r.latest">no release</template>
              <template v-else-if="r.latest === r.version">{{ r.version }} · up to date</template>
              <template v-else>{{ r.version }} → {{ r.latest }}</template>
            </span>
          </label>
        </li>
        <li v-if="!latestRows.length" class="px-3 py-2 text-sm text-fg-muted">Nothing here can be deployed from the dashboard.</li>
      </ul>
      <p v-if="latestChosen.some((r) => r.kind === 'api')" class="mt-3 text-xs text-fg-muted">The backend's database is backed up before its update, and its migrations run.</p>      <p v-if="updateLatest.error.value" class="mt-3 text-sm text-bad">{{ errorMessage(updateLatest.error.value) }}</p>
      <div class="mt-4 flex justify-end gap-2">
        <Button variant="ghost" @click="latestOpen = false">Cancel</Button>
        <Button :disabled="!latestChosen.length || !!running" :loading="updateLatest.isPending.value" @click="updateLatest.mutate()">
          <Rocket class="size-4" />Deploy {{ latestChosen.length || '' }}
        </Button>
      </div>
    </Modal>

    <NewAppDeployment v-model:open="addAppOpen" :codename="d.data.value.client.codename" />
    <nav v-if="d.data.value.apps.length > 1 || !vec" class="mb-4 flex flex-wrap gap-1.5" aria-label="This client's apps">
      <RouterLink
        v-for="a in d.data.value.apps"
        :key="a.key"
        :to="{name: 'client', params: {codename: d.data.value.client.codename}, query: a.key === 'vec' ? {} : {app: a.key}}"
        :class="[
          'rounded-md border px-2.5 py-1 text-xs',
          a.key === d.data.value.app.key ? 'border-fg bg-fg text-bg' : 'border-border text-fg-muted hover:text-fg',
        ]"
      >
        {{ a.name }}
      </RouterLink>
    </nav>

    <div class="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div class="min-w-0 space-y-6 lg:col-span-2" data-section-group="main">
        <MigrationPanel
          v-if="vec && !migrationDismissed"
          :deployment-id="d.data.value.id"
          :codename="d.data.value.client.codename"
          :components="d.data.value.components"
          :busy="!!running || !d.data.value.server.online"
          @started="started"
          @cancelled="(r) => ((removing = '/migrations'), started(r))"
        />

        <Card title="Components" flush>
          <ul class="divide-y divide-border">
            <li v-for="c in d.data.value.components" :key="c.key" class="space-y-2 px-4 py-3">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium">{{ c.name }}</span>
                <Badge v-if="c.version" tone="ok">{{ c.version }}</Badge>
                <Badge v-else>not deployed</Badge>
                <template v-if="c.kind === 'spa'">
                  <Badge v-if="frontendHealth(c.key)" :tone="frontendHealth(c.key)!.ok && frontendHealth(c.key)!.version === c.version ? 'ok' : 'warn'" :title="frontendHealth(c.key)!.error ?? ''">
                    {{ frontendHealth(c.key)!.ok ? `serving ${frontendHealth(c.key)!.version ?? '?'}` : frontendHealth(c.key)!.status || 'unreachable' }}
                  </Badge>
                </template>
                <template v-else-if="live(c.key)">
                  <Badge :tone="live(c.key)!.state !== 'running' ? 'bad' : live(c.key)!.health === 'healthy' ? 'ok' : 'warn'">
                    {{ live(c.key)!.state }}{{ live(c.key)!.health ? ` · ${live(c.key)!.health}` : '' }}
                  </Badge>
                </template>
                <span v-if="c.deployedAt" class="text-xs text-fg-muted">deployed {{ ago(c.deployedAt) }}</span>
                <span class="ml-auto flex items-center gap-1">
                  <Button v-if="isContainer(c.kind)" size="sm" variant="ghost" title="Open the live log in its own window" @click="openLog({deploymentId: d.data.value.id, component: c.key})">
                    <ScrollText class="size-3.5" />Log
                  </Button>
                  <Button
                    v-if="!c.required && c.kind === 'spa'"
                    size="sm"
                    variant="ghost"
                    :disabled="!!running || !d.data.value.server.online"
                    :title="`Remove ${c.name} from this client`"
                    @click="(removingComponent = c), (removeComponentConfirm = ''), removeComponentM.reset()"
                  >
                    <Trash2 class="size-3.5" />Remove
                  </Button>
                </span>
              </div>
              <div class="flex flex-wrap gap-3">
                <a v-for="host in c.hostnames" :key="host" :href="c.kind === 'api' ? `https://${host}/healthz` : `https://${host}/`" target="_blank" rel="noopener" class="inline-flex items-center gap-1 font-mono text-xs text-fg-muted hover:text-fg">
                  {{ host }}<ExternalLink class="size-3" />
                </a>
              </div>
              <div v-if="c.deployable" class="flex flex-wrap items-center gap-2 pt-1">
                <select v-model="pick[c.key]" class="h-7 rounded-md border border-border bg-panel px-2 text-xs">
                  <option :value="undefined" disabled>version</option>
                  <option v-for="v in versionsOf(c.key)" :key="v" :value="v">{{ v }}{{ v === c.version ? ' (running)' : '' }}</option>
                </select>
                <Button v-if="!neverDeployed" size="sm" :disabled="!pick[c.key] || !!running || !d.data.value.server.online" :loading="deploy.isPending.value" @click="deploy.mutate(c)">
                  <Rocket class="size-3.5" />Deploy
                </Button>
                <Button
                  v-if="c.previousVersion && c.previousVersion !== c.version"
                  size="sm"
                  variant="secondary"
                  :disabled="!!running || !d.data.value.server.online"
                  :title="`Go back to ${c.previousVersion}, the version before the last update`"
                  @click="(rollingBack = c), rollback.reset()"
                >
                  <Undo2 class="size-3.5" />Roll back to {{ c.previousVersion }}
                </Button>
                <template v-if="isContainer(c.kind) && live(c.key)">
                  <Button size="sm" variant="secondary" :disabled="!!running" @click="action.mutate({key: c.key, action: 'restart'})"><RotateCw class="size-3.5" />Restart</Button>
                  <Button v-if="live(c.key)!.state === 'running'" size="sm" variant="secondary" :disabled="!!running" @click="action.mutate({key: c.key, action: 'stop'})"><Square class="size-3.5" />Stop</Button>
                  <Button v-else size="sm" variant="secondary" :disabled="!!running" @click="action.mutate({key: c.key, action: 'start'})"><Play class="size-3.5" />Start</Button>
                </template>
              </div>
              <VersionChanges v-if="c.deployable && c.version && pick[c.key] && pick[c.key] !== c.version" :component="c.key" :from="c.version" :to="pick[c.key]!" />
              <p v-else-if="!c.deployable" class="text-xs text-fg-muted">Deploying this component from the dashboard comes next.</p>
              <p v-if="c.deployable && versions.data.value?.[c.key]?.error" class="text-xs text-bad">{{ versions.data.value[c.key]!.error }}</p>
            </li>
            <li v-for="c in d.data.value.addable" :key="c.key" class="space-y-2 px-4 py-3">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium text-fg-muted">{{ c.name }}</span>
                <Badge>not installed</Badge>
                <span class="font-mono text-xs text-fg-muted">{{ c.defaultPrefix }}.{{ d.data.value.client.codename }}.…</span>
              </div>
              <div class="flex flex-wrap items-center gap-2 pt-1">
                <select v-model="pick[c.key]" class="h-7 rounded-md border border-border bg-panel px-2 text-xs">
                  <option :value="undefined" disabled>version</option>
                  <option v-for="v in versionsOf(c.key)" :key="v" :value="v">{{ v }}</option>
                </select>
                <Button size="sm" :disabled="!pick[c.key] || !!running || !d.data.value.server.online || neverDeployed" :loading="add.isPending.value" @click="add.mutate(c.key)">
                  <Rocket class="size-3.5" />Add and deploy
                </Button>
              </div>
              <p v-if="versions.data.value?.[c.key]?.error" class="text-xs text-bad">{{ versions.data.value[c.key]!.error }}</p>
              <p v-else-if="versions.data.value && !versionsOf(c.key).length" class="text-xs text-fg-muted">No release published yet.</p>
            </li>
          </ul>
          <div v-if="neverDeployed && !running" class="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 text-sm">
            <span class="text-fg-muted">Setup didn't finish. Every step is safe to run again.</span>
            <Button size="sm" class="ml-auto" :disabled="!Object.keys(pick).length || !d.data.value.server.online" :loading="reprovision.isPending.value" @click="reprovision.mutate()">
              Run setup and deploy again
            </Button>
          </div>
          <p v-if="actionError" class="px-4 pb-3 text-sm text-bad">{{ errorMessage(actionError) }}</p>
          <p v-else-if="d.data.value.server.notReady" class="px-4 pb-3 text-sm text-warn">{{ d.data.value.server.notReady }}</p>
        </Card>

        <ReportSeeds v-if="vec" :deployment-id="d.data.value.id" :busy="!!running || !d.data.value.server.online" @started="started" />

        <LanAccessPanel
          :vec="vec"
          :deployment-id="d.data.value.id"
          :components="d.data.value.components"
          :busy="!!running || !d.data.value.server.online"
          @started="started"
        />

        <DomainList
          v-if="vec"
          :deployment-id="d.data.value.id"
          :components="d.data.value.components"
          :busy="!!running || !d.data.value.server.online"
          @started="started"
        />

        <DnsPropagation :deployment-id="d.data.value.id" />

        <Card title="Environment" description="This deployment's own values and the shared ones it inherits. Changes apply at the next deploy." flush scroll>
          <template #actions>
            <Button size="sm" variant="secondary" @click="editing = {key: '', value: '', secret: true}">Add or override</Button>
          </template>
          <!-- Wide enough that names and values stay readable; on a phone the card scrolls sideways. -->
          <table class="w-full min-w-[40rem] text-sm">
            <tbody>
              <tr v-if="editing" class="border-b border-border bg-muted/40">
                <td class="px-4 py-2">
                  <Input v-model="editing.key" placeholder="KEY_NAME" mono list="region-setting-keys" />
                  <datalist id="region-setting-keys"><option v-for="k in REGION_KEYS" :key="k" :value="k" /></datalist>
                </td>
                <td class="px-4 py-2"><SettingValueInput v-model="editing.value" :setting-key="editing.key" :secret="editing.secret" /></td>
                <td class="space-x-1 px-4 py-2 text-right whitespace-nowrap">
                  <label v-if="!isRegionKey(editing.key)" class="mr-2 text-xs"><input v-model="editing.secret" type="checkbox" class="mr-1" />secret</label>
                  <Button size="sm" :disabled="!editing.key || !editing.value" :loading="saveSetting.isPending.value" @click="saveSetting.mutate()">Save</Button>
                  <Button size="sm" variant="ghost" @click="editing = null">Cancel</Button>
                </td>
              </tr>
              <tr v-for="s in settings.data.value" :key="s.key" class="border-b border-border last:border-0">
                <td class="w-64 px-4 py-2 font-mono text-xs">
                  {{ s.key }}
                  <Badge v-if="s.source === 'shared'" class="ml-1">shared</Badge>
                  <Badge v-else-if="s.source === 'default'" class="ml-1" title="Not set here or in Settings → Deploy; the backend uses this">backend default</Badge>
                  <Badge v-else-if="s.managed" class="ml-1">managed</Badge>
                </td>
                <td class="min-w-48 px-4 py-2 font-mono text-xs break-all">
                  <span v-if="s.source === 'default'" class="text-fg-muted">{{ s.value }}</span>
                  <template v-else-if="!s.secret">{{ s.value }}</template>
                  <template v-else-if="revealed[s.key] !== undefined">{{ revealed[s.key] }}</template>
                  <span v-else class="text-fg-muted">••••••••</span>
                </td>
                <td class="space-x-1 px-4 py-2 text-right whitespace-nowrap">
                  <Button
                    v-if="s.secret && s.source === 'deployment'"
                    size="icon"
                    variant="ghost"
                    :title="revealed[s.key] !== undefined ? 'Hide' : 'Show (recorded in the audit log)'"
                    @click="revealed[s.key] !== undefined ? delete revealed[s.key] : reveal.mutate(s.key)"
                  >
                    <EyeOff v-if="revealed[s.key] !== undefined" class="size-4" /><Eye v-else class="size-4" />
                  </Button>
                  <Button v-if="!s.managed" size="sm" variant="ghost" @click="editing = {key: s.key, value: s.secret ? '' : (s.value ?? ''), secret: s.secret}">
                    {{ s.source === 'shared' ? 'Override' : s.source === 'default' ? 'Set' : 'Change' }}
                  </Button>
                  <Button v-if="s.source === 'deployment' && !s.managed" size="sm" variant="ghost" @click="removeSetting.mutate(s.key)">Remove</Button>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="saveSetting.error.value || reveal.error.value" class="px-4 pb-3 text-sm text-bad">{{ errorMessage(saveSetting.error.value ?? reveal.error.value) }}</p>
        </Card>
        <LocalDatabases
          v-if="vec && d.data.value.localDatabase"
          :server-id="d.data.value.server.id"
          :online="d.data.value.server.online"
          :database="d.data.value.databaseName!"
          title="Backups"
          :description="`This client's database is ${d.data.value.server.name}'s own Postgres, so its backups are kept on the machine (/var/backups/deployer-agent) and uploaded to the backup bucket when Off-site is on for the server. Nightly and Off-site are the server's switches. Backups before updates and deletes still happen.`"
        />
        <Card v-else-if="vec || d.data.value.clusterName" title="Backups" description="Successful backups of this client's database. Failed attempts are in History." flush scroll>
          <template #actions>
            <label
              class="flex items-center gap-2 text-xs text-fg-muted"
              title="Off: this client is left out of the nightly backups. Backups before updates, restores, moves and deletes still happen."
            >
              <input type="checkbox" :checked="d.data.value.autoBackup" :disabled="setAutoBackup.isPending.value" @change="setAutoBackup.mutate(($event.target as HTMLInputElement).checked)" />
              Nightly backups
            </label>
            <Button size="sm" variant="secondary" :disabled="!!running || !d.data.value.server.online" @click="(backupOpen = true), (backupWhy = ''), backupNow.reset()">
              Back up now
            </Button>
          </template>
          <BackupList :backups="backups.data.value ?? []" can-restore :busy="!!running || !d.data.value.server.online" @started="started" />
        </Card>

        <section>
          <h2 class="mb-1 text-sm font-semibold">Errors and crashes</h2>
          <p class="mb-3 text-xs text-fg-muted">Crashes and restarts of this client's backend, and the errors it logs.</p>
          <ErrorHistory :client="d.data.value.client.codename" scroll />
        </section>

        <Card title="Requests" description="Last 24 hours, from the server's access log.">
          <RequestUsage :hours="24" :client="d.data.value.client.codename" compact />
        </Card>

        <!-- A finished migration that was dismissed: kept here at the bottom (switching back is still in it). -->
        <MigrationPanel
          v-if="vec && migrationDismissed"
          :deployment-id="d.data.value.id"
          :codename="d.data.value.client.codename"
          :components="d.data.value.components"
          :busy="!!running || !d.data.value.server.online"
          @started="started"
          @cancelled="(r) => ((removing = '/migrations'), started(r))"
        />
      </div>

      <div class="min-w-0 space-y-6" data-section-group="side">
        <Card v-if="vec" title="Health">
          <template v-if="health.data.value">
            <div v-if="health.data.value.api" class="mb-2 flex items-center gap-2">
              <Badge :tone="health.data.value.ok ? 'ok' : 'bad'">{{ health.data.value.ok ? 'ready' : health.data.value.status || 'unreachable' }}</Badge>
              <span class="text-xs text-fg-muted">checked {{ ago(health.data.value.checkedAt) }}</span>
            </div>
            <dl v-if="h" class="grid grid-cols-2 gap-y-1 text-sm">
              <dt class="text-fg-muted">Version</dt><dd class="font-mono text-xs">{{ h.version }} <span class="text-fg-muted">{{ h.commit }}</span></dd>
              <dt class="text-fg-muted">Up</dt><dd>{{ duration(h.uptimeSeconds ?? null) }}</dd>
              <dt class="text-fg-muted">Migrations</dt><dd>{{ h.migrations?.applied ?? '?' }} applied, {{ h.migrations?.pending ?? '?' }} pending</dd>
            </dl>
            <p v-else-if="health.data.value.api && 'error' in health.data.value" class="text-xs text-bad">{{ health.data.value.error }}</p>
            <dl v-if="health.data.value.frontends.length" class="mt-3 grid grid-cols-2 gap-y-1 border-t border-border pt-3 text-sm">
              <template v-for="f in health.data.value.frontends" :key="f.key">
                <dt class="text-fg-muted capitalize">{{ f.key }}</dt>
                <dd class="font-mono text-xs" :class="f.ok ? '' : 'text-bad'" :title="f.error ?? ''">{{ f.ok ? (f.version ?? 'no version.json') : f.status || 'unreachable' }}</dd>
              </template>
            </dl>
          </template>
          <p v-else class="text-sm text-fg-muted">Nothing deployed yet.</p>
        </Card>

        <Card title="Where it runs">
          <dl class="grid grid-cols-3 gap-y-1.5 text-sm">
            <dt class="text-fg-muted">Server</dt>
            <dd class="col-span-2">
              <RouterLink :to="`/servers/${d.data.value.server.id}`" class="hover:underline">{{ d.data.value.server.name }}</RouterLink>
              <Badge :tone="d.data.value.server.online ? 'ok' : 'bad'" class="ml-2">{{ d.data.value.server.online ? 'online' : 'offline' }}</Badge>
            </dd>
            <dt class="text-fg-muted">Database</dt>
            <dd class="col-span-2 font-mono text-xs">
              {{ d.data.value.databaseName }}
              <span class="font-sans text-fg-muted">on {{ d.data.value.clusterName ?? (d.data.value.localDatabase ? `${d.data.value.server.name}'s own Postgres` : '—') }}</span>
            </dd>
            <dt class="text-fg-muted">Uses</dt>
            <dd class="col-span-2 text-sm" :title="usage.data.value?.note ?? ''">
              <template v-if="usage.data.value">
                <span class="tabular">{{ bytes(usage.data.value.memoryBytes) }}</span> <span class="text-xs text-fg-muted">memory</span> ·
                <span class="tabular">{{ bytes(usage.data.value.diskBytes) }}</span> <span class="text-xs text-fg-muted">disk</span> ·
                <span class="tabular">{{ bytes(usage.data.value.databaseBytes) }}</span> <span class="text-xs text-fg-muted">database</span>
                <span v-if="usage.data.value.note" class="block text-xs text-fg-muted">{{ usage.data.value.note }}</span>
              </template>
              <span v-else class="text-xs text-fg-muted">…</span>
            </dd>
            <dt class="text-fg-muted">Running</dt>
            <dd class="col-span-2 space-y-0.5">
              <div v-for="c in d.data.value.containers" :key="c.container" class="font-mono text-xs">
                {{ c.state === 'files' ? `${c.component}/${c.container}` : c.container }} <span class="text-fg-muted">{{ c.state === 'files' ? 'files' : `${c.version} · ${c.state}` }}{{ c.live ? ' · live' : '' }}</span>
              </div>
              <span v-if="!d.data.value.containers.length" class="text-xs text-fg-muted">none</span>
            </dd>
            <dt class="text-fg-muted">Rollouts</dt>
            <dd class="col-span-2 text-sm">
              <label class="inline-flex items-center gap-2" title="A pinned client is left out of rollouts and only updated by hand">
                <input type="checkbox" :checked="d.data.value.pinned" :disabled="setPinned.isPending.value" @change="setPinned.mutate(($event.target as HTMLInputElement).checked)" />
                Pinned (skipped by rollouts)
              </label>
              <label class="ml-4 inline-flex items-center gap-2" title="Rollouts update wave 1 first; each later wave starts only once the one before updated and is healthy">
                Wave
                <select
                  :value="d.data.value.rolloutWave"
                  :disabled="setWave.isPending.value"
                  class="h-7 rounded-md border border-border bg-panel px-1 text-sm"
                  @change="setWave.mutate(Number(($event.target as HTMLSelectElement).value))"
                >
                  <option v-for="w in 9" :key="w" :value="w">{{ w }}</option>
                </select>
              </label>
            </dd>
          </dl>
        </Card>

        <Card v-if="tasks.data.value?.length" title="History" flush scroll>
          <ul class="max-h-[32rem] divide-y divide-border overflow-y-auto">
            <li v-for="t in tasks.data.value" :key="t.id" class="cursor-pointer px-4 py-2.5 text-sm hover:bg-muted/60" @click="openTaskId = t.id">
              <div class="flex items-center gap-2">
                <Badge :tone="taskTone(t.status)">{{ t.status }}</Badge>
                <span class="min-w-0 truncate font-medium" :title="taskLabel(t)">{{ taskLabel(t) }}</span>
              </div>
              <div v-if="t.error" class="mt-1 truncate text-xs text-bad" :title="t.error">{{ t.error }}</div>
              <div class="mt-0.5 truncate text-xs text-fg-muted">{{ t.requestedBy }} · {{ ago(t.createdAt) }}</div>
            </li>
          </ul>
        </Card>

        <Card v-if="vec" title="Move to another server">
          <p class="mb-3 text-sm text-fg-muted">
            Moves the apps, the client's files and its DNS to another server, at the versions it runs now. The database stays on its cluster (moving it is
            separate, below). The client is
            down from when its backend stops here until it runs on the new server.
          </p>
          <Button variant="secondary" :disabled="!!running" @click="openMove"><Truck class="size-4" />Move {{ d.data.value.client.codename }}</Button>
        </Card>

        <DatabaseMove v-if="vec" :deployment-id="d.data.value.id" :codename="d.data.value.client.codename" :busy="!!running" @started="started" @open-task="(id) => (openTaskId = id)" />

        <Card v-if="!vec" :title="`Remove ${d.data.value.app.name}`">
          <p class="mb-3 text-sm text-fg-muted">
            Removes {{ d.data.value.app.name }} from this client: {{ d.data.value.components.map((c) => c.name).join(', ') }}, their containers and folders on
            {{ d.data.value.server.name }}, and their DNS records.
            <template v-if="d.data.value.databaseName">
              Its database {{ d.data.value.databaseName }} is backed up first
              {{ d.data.value.clusterName ? 'and then dropped' : `and kept on ${d.data.value.server.name}'s Postgres` }}.
            </template>
            The client's other apps stay.
          </p>
          <Button variant="danger" :disabled="!!running" @click="(deleteOpen = true), (confirmText = '')"><Trash2 class="size-4" />Remove {{ d.data.value.app.name }}</Button>
        </Card>
        <Card v-else title="Delete client">
          <p class="mb-3 text-sm text-fg-muted">
            Deletes <strong class="text-fg">every app of this client</strong> ({{ d.data.value.components.map((c) => c.name).join(', ') }})
            <strong class="text-fg">and its database</strong>. The database is backed up first; nothing is deleted if that backup fails.
          </p>
          <Button variant="danger" :disabled="!!running" @click="(deleteOpen = true), (confirmText = '')"><Trash2 class="size-4" />Delete {{ d.data.value.client.codename }}</Button>
        </Card>
      </div>
    </div>

    <TaskModal v-model:task-id="openTaskId" @finished="taskFinished" />

    <Modal
      :open="!!removingComponent"
      :title="`Remove ${removingComponent?.name ?? ''}?`"
      description="Its container or files and its address on the server are removed, along with its DNS records. The backend is then redeployed at the version it runs, so it stops accepting calls from that address. The client's data isn't touched. It can be added back later."
      @update:open="(v) => !v && (removingComponent = null)"
    >
      <form v-if="removingComponent" @submit.prevent="removeComponentM.mutate()">
        <p class="mb-2 text-sm">
          Addresses: <span class="font-mono text-xs">{{ removingComponent.hostnames.join(', ') || 'none' }}</span>
        </p>
        <label class="mb-1 block text-xs text-fg-muted" for="rc-confirm">Type <span class="font-mono text-fg">{{ removingComponent.key }}</span> to confirm</label>
        <Input id="rc-confirm" v-model="removeComponentConfirm" autocomplete="off" />
        <div class="mt-4 flex gap-2">
          <Button type="submit" variant="danger" :disabled="removeComponentConfirm.trim() !== removingComponent.key" :loading="removeComponentM.isPending.value">Remove</Button>
          <Button type="button" variant="ghost" @click="removingComponent = null">Cancel</Button>
        </div>
        <p v-if="removeComponentM.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(removeComponentM.error.value) }}</p>
      </form>
    </Modal>
    <Modal v-model:open="backupOpen" title="Back up the database" description="Say why this backup is being made. It's shown in the backups list.">
      <form @submit.prevent="backupNow.mutate()">
        <Input v-model="backupWhy" placeholder="e.g. Before importing last year's orders" autocomplete="off" maxlength="500" />
        <div class="mt-3 flex gap-2">
          <Button type="submit" :disabled="backupWhy.trim().length < 3" :loading="backupNow.isPending.value">Back up now</Button>
          <Button type="button" variant="ghost" @click="backupOpen = false">Cancel</Button>
        </div>
        <p v-if="backupNow.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(backupNow.error.value) }}</p>
      </form>
    </Modal>

    <Modal v-model:open="rollbackOpen" :title="`Roll ${rollingBack?.name} back to ${rollingBack?.previousVersion}?`">
      <template v-if="rollingBack">
        <p class="mb-3 text-sm">
          {{ rollingBack.name }} goes from <span class="font-mono">{{ rollingBack.version }}</span> back to
          <span class="font-mono">{{ rollingBack.previousVersion }}</span>. Traffic moves only once it's healthy, so a failed rollback leaves
          {{ rollingBack.version }} serving.
        </p>
        <VersionChanges v-if="rollingBack.version && rollingBack.previousVersion" :component="rollingBack.key" :from="rollingBack.version" :to="rollingBack.previousVersion" class="mb-3" />
        <p v-if="rollingBack.kind === 'api'" class="mb-3 rounded-md border border-warn/40 bg-warn/8 p-3 text-sm">
          The database is left as it is: the update's migrations aren't undone, and data entered since stays. If you need the data as it was
          before the update, restore the "Before update" backup under Backups afterwards.
        </p>
        <div class="flex gap-2">
          <Button :loading="rollback.isPending.value" @click="rollback.mutate()"><Undo2 class="size-4" />Roll back</Button>
          <Button variant="ghost" @click="rollingBack = null">Cancel</Button>
        </div>
        <p v-if="rollback.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(rollback.error.value) }}</p>
      </template>
    </Modal>

    <Modal v-model:open="moveOpen" :title="`Move ${d.data.value.client.codename} off ${d.data.value.server.name}`" wide>
      <ol class="mb-4 list-decimal space-y-1 pl-5 text-sm text-fg-muted">
        <li>The new server is let into the database cluster, and the database is backed up.</li>
        <li>The backend here is stopped: <strong class="text-fg">the client is down from this point</strong>.</li>
        <li>Its files (public, views, sketches, expenses) are copied to the new server through the backup bucket.</li>
        <li>DNS moves, then every app is deployed there at the version it runs now.</li>
        <li>The containers here are removed; the files here are kept until you remove them.</li>
      </ol>
      <p class="mb-4 text-sm text-fg-muted">
        If anything fails before the end, DNS goes back and the client is started here again. Own domains with an A record need changing by hand
        afterwards (the log lists them). Search results fill in again at the backend's nightly search resync.
      </p>
      <p v-if="moveTargets.isLoading.value" class="text-sm text-fg-muted">Checking the servers…</p>
      <ul v-else class="mb-4 space-y-1.5">
        <li v-for="t in moveTargets.data.value ?? []" :key="t.id">
          <label :class="['flex items-start gap-2 rounded-md border p-2 text-sm', t.blocked ? 'border-border opacity-60' : 'cursor-pointer border-border hover:bg-muted', moveTo === t.id && 'border-fg']">
            <input v-model="moveTo" type="radio" name="move-to" :value="t.id" :disabled="!!t.blocked" class="mt-1" />
            <span>
              <span class="font-medium">{{ t.name }}</span> <span class="font-mono text-xs text-fg-muted">{{ t.publicIp }}</span>
              <span v-if="t.blocked" class="block text-xs text-warn">{{ t.blocked }}</span>
            </span>
          </label>
        </li>
        <li v-if="moveTargets.data.value && !moveTargets.data.value.length" class="text-sm text-fg-muted">There is no other server.</li>
      </ul>
      <template v-if="moveTarget">
        <p class="mb-2 text-sm">Type <span class="font-mono">{{ d.data.value.client.codename }}</span> to move it to {{ moveTarget.name }}.</p>
        <Input v-model="moveConfirm" mono autocomplete="off" />
      </template>
      <p v-if="move.error.value" class="mt-3 text-sm text-bad">{{ errorMessage(move.error.value) }}</p>
      <div class="mt-4 flex gap-2">
        <Button :disabled="!moveTarget || moveConfirm !== d.data.value.client.codename" :loading="move.isPending.value" @click="move.mutate()">
          <Truck class="size-4" />Move to {{ moveTarget?.name ?? '…' }}
        </Button>
        <Button variant="ghost" @click="moveOpen = false">Cancel</Button>
      </div>
    </Modal>

    <Modal v-if="!vec" v-model:open="deleteOpen" :title="`Remove ${d.data.value.app.name} from ${d.data.value.client.displayName}?`">
      <p class="mb-3 text-sm text-fg-muted">
        Its containers, folders and DNS records go{{ d.data.value.databaseName ? `, after a backup of ${d.data.value.databaseName}` : '' }}.
      </p>
      <p class="mb-2 text-sm">Type <span class="font-mono font-medium">{{ d.data.value.client.codename }}</span> to confirm.</p>
      <Input v-model="confirmText" mono autocomplete="off" />
      <div class="mt-3 flex gap-2">
        <Button variant="danger" :disabled="confirmText !== d.data.value.client.codename" :loading="remove.isPending.value" @click="remove.mutate()">Remove {{ d.data.value.app.name }}</Button>
        <Button variant="ghost" @click="deleteOpen = false">Cancel</Button>
      </div>
      <p v-if="remove.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(remove.error.value) }}</p>
    </Modal>
    <Modal v-else v-model:open="deleteOpen" :title="`Delete ${d.data.value.client.displayName} (${d.data.value.client.codename})?`">
      <div class="mb-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm">
        <p class="mb-1 font-medium text-bad">This deletes the client's apps AND its database.</p>
        <ul class="list-disc space-y-0.5 pl-5">
          <li>
            <strong>Apps:</strong> {{ d.data.value.components.map((c) => c.name).join(', ') }}: their containers, files and Caddy routes on
            {{ d.data.value.server.name }}, plus the DNS records {{ d.data.value.components.flatMap((c) => c.hostnames).join(', ') }}
          </li>
          <li>
            <strong>Database:</strong> <span class="font-mono">{{ d.data.value.databaseName }}</span> and its role on {{ d.data.value.clusterName }},
            and its search index
          </li>
        </ul>
      </div>
      <p class="mb-3 text-sm text-fg-muted">
        First the database is backed up to the backup bucket. If the backup fails, nothing is deleted. The backup is kept and stays
        downloadable from Settings → Deploy → Backups.
      </p>
      <p class="mb-2 text-sm">Type <span class="font-mono font-medium">{{ d.data.value.client.codename }}</span> to confirm.</p>
      <Input v-model="confirmText" mono autocomplete="off" />
      <div class="mt-3 flex gap-2">
        <Button variant="danger" :disabled="confirmText !== d.data.value.client.codename" :loading="remove.isPending.value" @click="remove.mutate()">Back up, then delete apps and database</Button>
        <Button variant="ghost" @click="deleteOpen = false">Cancel</Button>
      </div>
      <p v-if="remove.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(remove.error.value) }}</p>
    </Modal>
  </template>
</template>
