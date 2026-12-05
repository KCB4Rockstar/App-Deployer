<script setup lang="ts">
// A client being moved off pm2 on an old server: settings review, staging, verification, the switch and switching
// back. Shown on the client's page while the client has a migration.
import {computed, reactive, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {ArrowRight, Check, ExternalLink} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import {useComponentVersions} from '@/lib/versions'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'
import CapacityChecks from '@/components/CapacityChecks.vue'
import LanAccessPanel from '@/components/LanAccessPanel.vue'
import StagingModePicker from '@/components/StagingModePicker.vue'

const props = defineProps<{
  deploymentId: string
  codename: string
  components: {key: string; name: string; deployable: boolean; version: string | null; required: boolean; kind: string}[]
  /** Something else is running on the client's server. */
  busy: boolean
}>()
const emit = defineEmits<{started: [r: {taskId: string}]; cancelled: [r: {taskId: string}]}>()

const qc = useQueryClient()
const q = useQuery({
  queryKey: computed(() => ['migrations.get', props.deploymentId]),
  queryFn: () => trpc.migrations.get.query({deploymentId: props.deploymentId}),
})
const m = computed(() => q.data.value)

const STAGES = [
  {key: 'review', label: 'Review settings'},
  {key: 'staging', label: 'Test on staging'},
  {key: 'verified', label: 'Verified'},
  {key: 'live', label: 'Switched over'},
] as const
const stageIndex = computed(() => STAGES.findIndex((s) => s.key === m.value?.stage))

const KIND: Record<string, {label: string; tone: 'ok' | 'warn' | 'neutral' | 'bad'}> = {
  known: {label: 'carried over', tone: 'ok'},
  extra: {label: 'extra · carried over', tone: 'warn'},
  shared: {label: 'inherited', tone: 'neutral'},
  added: {label: 'generated', tone: 'neutral'},
  dropped: {label: 'left behind', tone: 'neutral'},
}
const extras = computed(() => m.value?.settingsReview.filter((r) => r.kind === 'extra') ?? [])
const showSettings = ref(false)
watch(
  () => m.value?.stage,
  (s) => (showSettings.value = s === 'review'),
  {immediate: true},
)


// ---- versions for staging
const deployable = computed(() => props.components.filter((c) => c.deployable))
const versions = useComponentVersions(() => deployable.value.map((c) => c.key))
const picked = reactive<Record<string, string>>({})
watch(
  () => [versions.data.value, props.components] as const,
  () => {
    for (const c of deployable.value) {
      if (picked[c.key]) continue
      picked[c.key] = c.version ?? versions.data.value?.[c.key]?.versions[0] ?? ''
    }
  },
  {immediate: true},
)
/** Picked instead of a version: an optional component that isn't brought along. */
const SKIP = 'skip'
const skippable = (c: {required: boolean; kind: string; version: string | null}) => !c.required && c.kind !== 'api' && !c.version
const skipped = computed(() => deployable.value.filter((c) => picked[c.key] === SKIP))
// Without the components picked to be left out.
const hostsOf = (h: Record<string, string[]> | undefined) =>
  Object.entries(h ?? {})
    .filter(([k]) => picked[k] !== SKIP)
    .flatMap(([, v]) => v)
const stagingLinks = computed(() => hostsOf(m.value?.stagingHostnames))
const liveLinks = computed(() => hostsOf(m.value?.liveHostnames))
const selectClass = 'h-9 w-full rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted'

const refresh = () => {
  qc.invalidateQueries({queryKey: ['migrations.get', props.deploymentId]})
  qc.invalidateQueries({queryKey: ['migrations.overview']})
}
const done = (r: {taskId: string}) => {
  refresh()
  emit('started', r)
}

// Room on the new server and the database for staging, checked before the first staging.
const capacity = useQuery({
  queryKey: computed(() => ['migrations.capacity', m.value?.id]),
  queryFn: () => trpc.migrations.capacity.query({id: m.value!.id}),
  enabled: computed(() => m.value?.stage === 'review'),
})
const ignoreCapacity = ref(false)
const tooTight = computed(() => m.value?.stage === 'review' && !!capacity.data.value?.some((c) => c.state === 'bad') && !ignoreCapacity.value)

// ---- how staging is made: a full copy, a light one (some big tables' rows left out), or skipped
const mode = ref<'full' | 'light' | 'skip'>('full')
const lightTables = ref<string[]>([])
watch(
  () => m.value?.id,
  () => {
    mode.value = m.value?.stagingMode === 'light' ? 'light' : 'full'
    lightTables.value = m.value?.lightTables ?? []
  },
  {immediate: true},
)
const lightReady = computed(() => !!m.value?.lightReady)
const tables = useQuery({
  queryKey: computed(() => ['migrations.tables', m.value?.id]),
  queryFn: () => trpc.migrations.tables.query({id: m.value!.id}),
  enabled: computed(() => mode.value === 'light' && lightReady.value && !!m.value),
  staleTime: 5 * 60_000,
})
const leftOut = computed(() => (tables.data.value ?? []).filter((t) => lightTables.value.includes(t.name)).reduce((n, t) => n + t.bytes, 0))
const totalSize = computed(() => (tables.data.value ?? []).reduce((n, t) => n + t.bytes, 0))
const stageLabel = computed(() =>
  mode.value === 'skip' ? 'Skip staging' : mode.value === 'light' ? 'Make a light copy and deploy staging' : m.value?.tunnelId ? 'Copy and deploy staging' : 'Back up, copy and deploy staging',
)
const stageBlocked = computed(() => mode.value === 'light' && (!lightReady.value || !lightTables.value.length))

const stage = useMutation({
  mutationFn: () =>
    trpc.migrations.stage.mutate({
      id: m.value!.id,
      versions: Object.fromEntries(Object.entries(picked).filter(([, v]) => v && v !== SKIP)),
      skip: skipped.value.map((c) => c.key),
      ignoreCapacity: ignoreCapacity.value,
      mode: mode.value,
      lightTables: mode.value === 'light' ? lightTables.value : [],
    }),
  onSuccess: done,
})
function askStage() {
  if (mode.value === 'skip' && !window.confirm(`Skip staging for ${props.codename}? Nothing is tested before the switch-over: it deploys these versions straight onto the live addresses (after backing up the database). You can still switch back to pm2 if something's wrong.`)) return
  stage.mutate()
}
const skippedStaging = computed(() => m.value?.stagingMode === 'skip')
const refreshOpen = ref(false)
watch(
  () => m.value?.stage,
  () => (refreshOpen.value = false),
)
// A finished migration can be put away: its card goes to the bottom of the client's page, for good (or until brought back).
const dismissed = computed(() => m.value?.stage === 'live' && !!m.value.dismissedAt)
const dismiss = useMutation({
  mutationFn: (v: boolean) => trpc.migrations.dismiss.mutate({id: m.value!.id, dismissed: v}),
  onSuccess: refresh,
})

const verify = useMutation({mutationFn: () => trpc.migrations.verify.mutate({id: m.value!.id}), onSuccess: refresh})
const cancel = useMutation({
  mutationFn: () => trpc.migrations.cancel.mutate({id: m.value!.id, confirm: confirmText.value}),
  onSuccess: (r) => {
    confirmOpen.value = null
    refresh()
    emit('cancelled', r)
  },
})

const confirmOpen = ref<'over' | 'back' | 'cancel' | null>(null)
const confirmText = ref('')
const confirmModal = computed({
  get: () => !!confirmOpen.value,
  set: (v) => {
    if (!v) confirmOpen.value = null
  },
})
function ask(kind: 'over' | 'back' | 'cancel') {
  confirmOpen.value = kind
  confirmText.value = ''
  switchOver.reset()
  switchBack.reset()
  cancel.reset()
}
const CONFIRM = {over: 'Stop the old backend and switch over', back: 'Switch back', cancel: 'Clean up and cancel the migration'}
function confirm() {
  if (confirmOpen.value === 'over') switchOver.mutate()
  else if (confirmOpen.value === 'back') switchBack.mutate()
  else cancel.mutate()
}
const switchOver = useMutation({
  mutationFn: () => trpc.migrations.switchOver.mutate({id: m.value!.id, confirm: confirmText.value}),
  onSuccess: (r) => {
    confirmOpen.value = null
    done(r)
  },
})
const switchBack = useMutation({
  mutationFn: () => trpc.migrations.switchBack.mutate({id: m.value!.id, confirm: confirmText.value}),
  onSuccess: (r) => {
    confirmOpen.value = null
    done(r)
  },
})

const runningSearch = computed(() => m.value?.oldSearch?.apps.filter((a) => a.status === 'online').map((a) => a.name) ?? [])
const stopSearch = useMutation({mutationFn: () => trpc.migrations.stopOldSearch.mutate({id: m.value!.id}), onSuccess: done})
function askStopSearch() {
  if (window.confirm(`Stop ${runningSearch.value.join(', ')} under pm2 on ${m.value?.source?.name}? Nothing is deleted, and switching back starts it again.`))
    stopSearch.mutate()
}
defineExpose({refresh})
</script>

<template>
  <Card v-if="m" :title="m.stage === 'live' ? 'Migrated from pm2' : 'Migration from pm2'" flush>
    <template #actions>
      <span class="text-xs text-fg-muted">pm2 app <span class="font-mono">{{ m.pm2Name }}</span> on {{ m.source?.name ?? 'a deleted server' }}</span>
      <Button
        v-if="m.stage === 'live'"
        size="sm"
        variant="ghost"
        :loading="dismiss.isPending.value"
        :title="dismissed ? 'Show this card at the top of the page again' : 'Move this card to the bottom of the page, for good'"
        @click="dismiss.mutate(!dismissed)"
      >
        {{ dismissed ? 'Move to top' : 'Dismiss' }}
      </Button>
    </template>

    <ol class="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3 text-sm">
      <template v-for="(s, i) in STAGES" :key="s.key">
        <li class="flex items-center gap-1.5" :class="i <= stageIndex ? 'text-fg' : 'text-fg-muted'">
          <span
            class="flex size-5 items-center justify-center rounded-full text-xs"
            :class="i < stageIndex ? 'bg-ok/20 text-ok' : i === stageIndex ? 'bg-fg text-bg' : 'bg-muted'"
          >
            <Check v-if="i < stageIndex" class="size-3" /><template v-else>{{ i + 1 }}</template>
          </span>
          {{ s.label }}
        </li>
        <ArrowRight v-if="i < STAGES.length - 1" class="size-3.5 text-fg-muted" />
      </template>
    </ol>

    <div class="space-y-3 px-4 py-3 text-sm">
      <p v-if="m.source?.notReady && m.stage !== 'review'" class="rounded-md border border-warn/40 bg-warn/8 p-2 text-xs">{{ m.source.notReady }}</p>

      <!-- review -->
      <template v-if="m.stage === 'review'">
        <p>
          The settings below were read from <span class="font-mono">{{ m.pm2Name }}</span>'s .env on {{ m.source?.name }}. Nothing has been deployed
          and nothing on the old server has changed.
        </p>
        <p v-if="extras.length" class="rounded-md border border-warn/40 bg-warn/8 p-2">
          <strong>{{ extras.length }} setting{{ extras.length === 1 ? '' : 's' }} the dashboard doesn't know about:</strong>
          <span class="font-mono">{{ extras.map((e) => e.key).join(', ') }}</span>. They're carried over as they are, after the known ones. Check
          they're still needed.
        </p>
        <p v-if="m.tunnelId">
          Starting staging copies <span class="font-mono">{{ m.liveDatabase }}</span> to <span class="font-mono">{{ m.stagingDatabase }}</span> on
          {{ m.source?.name }}'s own Postgres, copies the backend's own files (public, views, sketches, expenses) from
          <span class="font-mono">{{ m.pm2Name }}</span>'s folder, and runs these versions in containers on the same machine at
          <span class="font-mono">{{ stagingLinks.join(', ') }}</span> (a second tunnel name, to the machine's local Caddy). pm2 keeps serving
          <span class="font-mono">{{ liveLinks.join(', ') }}</span> and keeps using the real database. Nothing leaves the machine.
        </p>
        <p v-else>
          Starting staging backs up <span class="font-mono">{{ m.liveDatabase }}</span>, copies it to
          <span class="font-mono">{{ m.stagingDatabase }}</span>, copies the backend's own files (public, views, sketches, expenses: logos,
          print templates, attachments) from the old server, and deploys these versions at
          <span class="font-mono">{{ stagingLinks.join(', ') }}</span>. The old backend keeps serving
          <span class="font-mono">{{ liveLinks.join(', ') }}</span> and keeps using the real database.
        </p>
        <div class="grid max-w-md gap-2 sm:grid-cols-2">
          <label v-for="c in deployable" :key="c.key" class="text-xs text-fg-muted">
            {{ c.name }}
            <select v-model="picked[c.key]" :class="selectClass" class="mt-1 text-fg">
              <option v-for="v in versions.data.value?.[c.key]?.versions ?? []" :key="v" :value="v">{{ v }}</option>
              <option v-if="skippable(c)" :value="SKIP">Don't install</option>
            </select>
          </label>
        </div>
        <p v-if="skipped.length" class="rounded-md border border-border bg-muted/40 p-2 text-xs text-fg-muted">
          {{ skipped.map((c) => c.name).join(' and ') }} {{ skipped.length === 1 ? "isn't" : "aren't" }} brought along: {{ skipped.length === 1 ? 'its' : 'their' }}
          address{{ skipped.length === 1 ? '' : 'es' }} stay{{ skipped.length === 1 ? 's' : '' }} on {{ m.source?.name ?? 'the old server' }} as {{ skipped.length === 1 ? 'it is' : 'they are' }}, and
          {{ skipped.length === 1 ? "it's" : "they're" }} taken off this client. {{ skipped.length === 1 ? 'It' : 'They' }} can be added from Components later.
        </p>
        <StagingModePicker
          v-model:mode="mode"
          v-model:picked="lightTables"
          :local="!!m.tunnelId"
          :light-ready="lightReady"
          :tables="tables.data.value"
          :tables-loading="tables.isLoading.value"
          :tables-error="tables.error.value ? errorMessage(tables.error.value) : null"
          :left-out="leftOut"
          :total="totalSize"
        />
        <CapacityChecks
          v-if="mode !== 'skip'"
          v-model:override="ignoreCapacity"
          class="max-w-2xl"
          :checks="capacity.data.value"
          :loading="capacity.isLoading.value"
          :error="capacity.error.value ? errorMessage(capacity.error.value) : null"
        />
        <div class="flex flex-wrap gap-2">
          <Button
            :disabled="busy || (mode !== 'skip' && tooTight) || stageBlocked || deployable.some((c) => !picked[c.key])"
            :loading="stage.isPending.value"
            @click="askStage()"
          >
            {{ stageLabel }}
          </Button>
          <Button variant="ghost" :disabled="busy" @click="ask('cancel')">Cancel the migration…</Button>
        </div>
      </template>

      <!-- staging / verified -->
      <template v-else-if="m.stage === 'staging' || m.stage === 'verified'">
        <p v-if="skippedStaging">
          Staging was skipped by {{ m.verifiedBy }} {{ ago(m.verifiedAt) }}: nothing has been copied or deployed yet. The switch-over deploys
          <span class="font-mono">{{ Object.entries(m.stagingVersions ?? {}).map(([k, v]) => `${k} ${v}`).join(', ') }}</span> straight onto the live
          addresses. The old backend still serves them until then.
        </p>
        <p v-else>
          Staging runs against <span class="font-mono">{{ m.stagingDatabase }}</span>,
          <template v-if="m.stagingMode === 'light'">a light copy of the live data (no rows in <span class="font-mono">{{ m.lightTables?.join(', ') }}</span>).</template>
          <template v-else>a copy of the live data.</template>
          The old backend still serves the real addresses.
        </p>
        <ul v-if="!skippedStaging" class="space-y-0.5">
          <li v-for="h in stagingLinks" :key="h">
            <a :href="`https://${h}`" target="_blank" rel="noopener" class="inline-flex items-center gap-1 font-mono text-xs underline">{{ h }}<ExternalLink class="size-3" /></a>
          </li>
        </ul>
        <p v-if="m.stage === 'verified' && !skippedStaging" class="text-ok">Verified by {{ m.verifiedBy }} {{ ago(m.verifiedAt) }}.</p>
        <template v-if="refreshOpen">
          <StagingModePicker
            v-model:mode="mode"
            v-model:picked="lightTables"
            :local="!!m.tunnelId"
            :light-ready="lightReady"
            :tables="tables.data.value"
            :tables-loading="tables.isLoading.value"
            :tables-error="tables.error.value ? errorMessage(tables.error.value) : null"
            :left-out="leftOut"
            :total="totalSize"
          />
        </template>
        <div class="flex flex-wrap gap-2">
          <Button v-if="m.stage === 'staging'" :disabled="busy" :loading="verify.isPending.value" @click="verify.mutate()"><Check class="size-4" />It works: mark verified</Button>
          <Button v-if="m.stage === 'verified'" variant="danger" :disabled="busy || !!m.source?.notReady" @click="ask('over')">Switch over…</Button>
          <Button
            v-if="!refreshOpen"
            variant="secondary"
            :disabled="busy"
            :title="skippedStaging ? 'Make a staging copy after all' : 'Copies the live data and files again and redeploys staging'"
            @click="refreshOpen = true"
          >
            {{ skippedStaging ? 'Stage it after all…' : 'Refresh staging data…' }}
          </Button>
          <template v-else>
            <Button variant="secondary" :disabled="busy || stageBlocked" :loading="stage.isPending.value" @click="askStage()">{{ stageLabel }}</Button>
            <Button variant="ghost" @click="refreshOpen = false">Close</Button>
          </template>
          <Button variant="ghost" :disabled="busy" @click="ask('cancel')">Cancel the migration…</Button>
        </div>
      </template>

      <!-- live -->
      <template v-else-if="m.stage === 'live'">
        <p>
          Switched over {{ ago(m.switchedAt) }}. <span class="font-mono">{{ liveLinks.join(', ') }}</span> now run here against
          <span class="font-mono">{{ m.liveDatabase }}</span>. The old pm2 app is stopped but still installed on {{ m.source?.name ?? 'the old server' }}.
        </p>
        <Button v-if="m.source" variant="secondary" :disabled="busy || !!m.source.notReady" @click="ask('back')">
          {{ m.tunnelId ? `Switch back to pm2 app ${m.pm2Name}…` : `Switch back to ${m.source.name}…` }}
        </Button>

        <!-- the old pm2 Meilisearch, once nothing there needs it -->
        <div v-if="m.oldSearch" class="rounded-md border border-border p-3">
          <p class="font-medium">Old search service</p>
          <template v-if="runningSearch.length">
            <p class="mt-1 text-fg-muted">
              pm2 still runs <span class="font-mono">{{ runningSearch.join(', ') }}</span> (Meilisearch) on {{ m.source?.name }}. This client now searches
              with {{ m.tunnelId ? "the machine's" : "the new server's" }} own Meilisearch, which the backend fills from the database when it starts.
            </p>
            <p v-if="m.oldSearch.usedBy.length" class="mt-1 text-fg-muted">
              Leave it running for now: <span class="font-mono">{{ m.oldSearch.usedBy.join(', ') }}</span>
              {{ m.oldSearch.usedBy.length === 1 ? 'is' : 'are' }} still running under pm2 there and may search with it. Once
              {{ m.oldSearch.usedBy.length === 1 ? 'it has' : 'they have' }} moved too, it can be stopped here.
            </p>
            <template v-else>
              <p class="mt-1 text-fg-muted">
                Nothing else running under pm2 there uses it. Stopping it frees its memory; pm2 keeps it stopped across restarts, its data stays on the
                disk, and switching a client back starts it again.
              </p>
              <Button class="mt-2" size="sm" variant="secondary" :disabled="busy || !!m.source?.notReady" :loading="stopSearch.isPending.value" @click="askStopSearch">
                Stop {{ runningSearch.join(', ') }}…
              </Button>
            </template>
          </template>
          <p v-else class="mt-1 text-fg-muted">
            <span class="font-mono">{{ m.oldSearch.apps.map((a) => a.name).join(', ') }}</span> is stopped on {{ m.source?.name
            }}<template v-if="m.stoppedSearch?.length">, from here; switching back starts it again</template>.
          </p>
          <p v-if="stopSearch.error.value" class="mt-1 text-bad">{{ errorMessage(stopSearch.error.value) }}</p>
        </div>
      </template>

      <LanAccessPanel
        v-if="m.lan"
        :migration-id="m.id"
        :live="m.stage === 'live'"
        :lan="m.lan"
        :components="components"
        :busy="busy"
        @saved="(r) => (r.taskId ? done({taskId: r.taskId}) : refresh())"
      />

      <p v-for="e in [stage.error.value, verify.error.value].filter(Boolean)" :key="String(e)" class="text-bad">{{ errorMessage(e) }}</p>

      <button type="button" class="text-xs text-fg-muted underline" @click="showSettings = !showSettings">
        {{ showSettings ? 'Hide' : 'Show' }} the settings review ({{ m.settingsReview.length }})
      </button>
    </div>

    <table v-if="showSettings" class="w-full border-t border-border text-sm">
      <tbody>
        <tr v-for="r in m.settingsReview" :key="r.key" class="border-b border-border align-top last:border-0" :class="r.kind === 'extra' ? 'bg-warn/8' : ''">
          <td class="w-64 px-4 py-2 font-mono text-xs">{{ r.key }}<Badge v-if="r.secret" tone="neutral" class="ml-1.5">secret</Badge></td>
          <td class="w-40 px-3 py-2"><Badge :tone="KIND[r.kind]!.tone">{{ KIND[r.kind]!.label }}</Badge></td>
          <td class="px-3 py-2 text-xs text-fg-muted">{{ r.note }}</td>
        </tr>
      </tbody>
    </table>
  </Card>

  <Modal
    v-model:open="confirmModal"
    :title="confirmOpen === 'over' ? `Switch ${codename} over?` : confirmOpen === 'back' ? `Switch ${codename} back?` : `Cancel ${codename}'s migration?`"
    wide
  >
    <template v-if="m && confirmOpen === 'over'">
      <ol class="mb-3 list-decimal space-y-1 pl-5 text-sm">
        <li>The old backend (pm2 app <span class="font-mono">{{ m.pm2Name }}</span> on {{ m.source?.name }}) is <strong>stopped</strong>, not removed.</li>
        <li><span class="font-mono">{{ m.liveDatabase }}</span> is backed up, and the backend's files are copied again, so anything uploaded during staging comes along.</li>
        <template v-if="m.tunnelId">
          <li>The containers are deployed on <span class="font-mono">{{ liveLinks.join(', ') }}</span> against <span class="font-mono">{{ m.liveDatabase }}</span>. The backend runs its database migrations on it.</li>
          <li>The tunnel for those addresses moves from pm2 and nginx to the machine's local Caddy.</li>
          <li v-if="m.lan?.settings">
            Caddy takes over port{{ Object.keys(m.lan.settings.ports).length === 1 ? '' : 's' }}
            <span class="font-mono">{{ Object.values(m.lan.settings.ports).join(' and ') }}</span> on the site's network (nginx's site there is kept, not deleted),
            so local users keep <span class="font-mono">http://{{ m.lan.settings.addresses[0] }}:{{ m.lan.settings.ports.admin ?? Object.values(m.lan.settings.ports)[0] }}</span>.
          </li>
          <li>The staging tunnel name and <span class="font-mono">{{ m.stagingDatabase }}</span> are removed.</li>
        </template>
        <template v-else>
          <li>DNS for <span class="font-mono">{{ liveLinks.join(', ') }}</span> moves to this server.</li>
          <li>The apps are deployed on those addresses against <span class="font-mono">{{ m.liveDatabase }}</span>. The backend runs its database migrations on it.</li>
          <li>The staging addresses and <span class="font-mono">{{ m.stagingDatabase }}</span> are removed.</li>
        </template>
      </ol>
      <p v-if="m.tunnelId" class="mb-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm">
        {{ codename }} is unavailable from step 1 until the tunnel has moved, usually a few minutes (the backup and the deploy happen in between).
        If any step fails, the tunnel goes back and pm2 app {{ m.pm2Name }} is started again.
      </p>
      <p v-else class="mb-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm">
        {{ codename }} is unavailable from step 1 until DNS has moved, usually a minute or two. If any step fails, DNS goes back and the old
        backend is started again.
      </p>
    </template>
    <template v-else-if="m && confirmOpen === 'cancel'">
      <p class="mb-2 text-sm">Everything the migration made on this side is removed:</p>
      <ul class="mb-3 list-disc space-y-1 pl-5 text-sm">
        <li>the apps' containers, files and routes on this server, and the staging addresses <span class="font-mono">{{ stagingLinks.join(', ') }}</span></li>
        <li>the staging database <span class="font-mono">{{ m.stagingDatabase }}</span> and the copies of the live database taken for staging</li>
        <li>this client's page and its settings review</li>
      </ul>
      <p class="mb-3 rounded-md border border-ok/40 bg-ok/8 p-3 text-sm">
        Nothing on {{ m.source?.name ?? 'the old server' }} changes: pm2 app <span class="font-mono">{{ m.pm2Name }}</span> keeps serving
        <span class="font-mono">{{ liveLinks.join(', ') }}</span> from <span class="font-mono">{{ m.liveDatabase }}</span>, which isn't touched. You can migrate it
        again later from Migrations.
      </p>
    </template>
    <template v-else-if="m && m.tunnelId">
      <p class="mb-3 text-sm">
        pm2 app <span class="font-mono">{{ m.pm2Name }}</span> is started again, the tunnel goes back to it, and the backend's container is stopped.
        Both use the same database, so nothing written since the switch is lost. If the new backend changed the database's structure, the old one
        may not cope with it; check it afterwards.
      </p>
    </template>
    <template v-else-if="m">
      <p class="mb-3 text-sm">
        The old pm2 app is started again on {{ m.source?.name }}, DNS moves back to it, and the backend here is stopped. Both use the same database,
        so nothing written since the switch is lost. If the new backend changed the database's structure, the old one may not cope with it; check
        it afterwards.
      </p>
    </template>
    <p class="mb-2 text-sm">Type <span class="font-mono font-medium">{{ codename }}</span> to confirm.</p>
    <Input v-model="confirmText" mono autocomplete="off" />
    <div class="mt-3 flex gap-2">
      <Button
        :variant="confirmOpen === 'back' ? 'secondary' : 'danger'"
        :disabled="confirmText !== codename"
        :loading="switchOver.isPending.value || switchBack.isPending.value || cancel.isPending.value"
        @click="confirm()"
      >
        {{ confirmOpen ? CONFIRM[confirmOpen] : '' }}
      </Button>
      <Button variant="ghost" @click="confirmOpen = null">Close</Button>
    </div>
    <p v-if="switchOver.error.value || switchBack.error.value || cancel.error.value" class="mt-2 text-sm text-bad">
      {{ errorMessage(switchOver.error.value ?? switchBack.error.value ?? cancel.error.value) }}
    </p>
  </Modal>
</template>
