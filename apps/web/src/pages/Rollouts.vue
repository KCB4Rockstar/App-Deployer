<script setup lang="ts">
// Update one component to one version on many clients, in waves: test clients first, the rest once those are healthy.
import {computed, reactive, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Pause, Play, RefreshCw, Rocket, X} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import {useComponentVersions} from '@/lib/versions'
import PageHeader from '@/components/PageHeader.vue'
import TaskModal from '@/components/TaskModal.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Modal from '@/components/ui/Modal.vue'
import Empty from '@/components/ui/Empty.vue'
import ImageBuild from '@/components/ImageBuild.vue'

const qc = useQueryClient()
const DEPLOYABLE = ['backend', 'admin', 'inventory-assistant']
const components = useQuery({queryKey: ['components.list'], queryFn: () => trpc.components.list.query()})
const deployable = computed(() => (components.data.value ?? []).filter((c) => DEPLOYABLE.includes(c.key) && c.image))
const versions = useComponentVersions(() => deployable.value.map((c) => c.key))

const list = useQuery({
  queryKey: ['rollouts.list'],
  queryFn: () => trpc.rollouts.list.query(),
  refetchInterval: (q) => (q.state.data?.some((r) => r.status === 'running') ? 3000 : 30_000),
})
const active = computed(() => list.data.value?.find((r) => r.status === 'running' || r.status === 'paused') ?? null)
const selectedId = ref<string | null>(null)
const shownId = computed(() => selectedId.value ?? active.value?.id ?? list.data.value?.[0]?.id ?? null)
const detail = useQuery({
  queryKey: computed(() => ['rollouts.get', shownId.value]),
  queryFn: () => trpc.rollouts.get.query({id: shownId.value!}),
  enabled: computed(() => !!shownId.value),
  refetchInterval: (q) => (q.state.data?.status === 'running' ? 3000 : false),
})
const waves = computed(() => {
  const out = new Map<number, NonNullable<typeof detail.data.value>['targets']>()
  for (const t of detail.data.value?.targets ?? []) out.set(t.wave, [...(out.get(t.wave) ?? []), t])
  return [...out.entries()].sort((a, b) => a[0] - b[0])
})
const reload = () => {
  qc.invalidateQueries({queryKey: ['rollouts.list']})
  qc.invalidateQueries({queryKey: ['rollouts.get']})
}

// ---- planning a new rollout
const form = reactive({component: '', version: ''})
watch(deployable, (d) => {
  if (!form.component && d[0]) form.component = d[0].key
}, {immediate: true})
const versionsOf = computed(() => versions.data.value?.[form.component]?.versions ?? [])
watch(versionsOf, (v) => {
  if (!v.includes(form.version)) form.version = v[0] ?? ''
}, {immediate: true})

// ---- releases on their way: a tag's image build (GitHub Actions) that hasn't reached the version list yet
const builds = useQuery({
  queryKey: ['releases.builds'],
  queryFn: () => trpc.releases.builds.query(),
  refetchInterval: (q): number => (q.state.data?.repos.some((r) => r.builds.some((b) => b.status === 'running' || b.status === 'queued')) ? 5_000 : 60_000),
})
const DAY = 86_400_000
/** Release builds of the chosen component from the last two days whose version isn't in the list yet. */
const upcoming = computed(() =>
  // Until the version list has loaded, every release would look new.
  !versions.data.value?.[form.component] ? [] : (builds.data.value?.repos.find((r) => r.key === form.component)?.builds ?? []).filter(
    (b) => b.publishes && !versionsOf.value.includes(b.ref.replace(/^v/, '')) && b.status !== 'cancelled' && b.status !== 'skipped' && Date.now() - new Date(b.updatedAt).getTime() < 2 * DAY,
  ),
)
const refreshVersions = () => qc.invalidateQueries({queryKey: ['deploySettings.versions']})
// A release build that just passed has published its image: look for the new version right away.
const passed = computed(() =>
  (builds.data.value?.repos ?? []).flatMap((r) => r.builds.filter((b) => b.publishes && b.status === 'passed').map((b) => `${r.key}@${b.ref}`)),
)
watch(passed, (now, before) => {
  if (before && now.some((x) => !before.includes(x))) void refreshVersions()
})
const plan = useQuery({
  queryKey: computed(() => ['rollouts.plan', form.component, form.version]),
  queryFn: () => trpc.rollouts.plan.query({component: form.component, version: form.version}),
  enabled: computed(() => !!form.component && !!form.version),
})
// deployment id -> wave, and whether it's in the rollout. Both outlast a change of component or version, so a
// hand-picked set of clients stays picked; a client seen for the first time starts included.
const waveOf = reactive<Record<string, number>>({})
const picked = reactive<Record<string, boolean>>({})
watch(() => plan.data.value, (p) => {
  for (const c of p ?? []) {
    if (!(c.deploymentId in waveOf)) waveOf[c.deploymentId] = c.wave
    if (!(c.deploymentId in picked)) picked[c.deploymentId] = true
  }
}, {immediate: true})
const selectable = computed(() => (plan.data.value ?? []).filter((c) => !c.excluded))
const chosen = computed(() => selectable.value.filter((c) => picked[c.deploymentId]))
const allPicked = computed(() => selectable.value.length > 0 && chosen.value.length === selectable.value.length)
const somePicked = computed(() => chosen.value.length > 0 && !allPicked.value)
const pickAll = (on: boolean) => {
  for (const c of selectable.value) picked[c.deploymentId] = on
}
const chosenWaves = computed(() => [...new Set(chosen.value.map((c) => waveOf[c.deploymentId]!))].sort())

const confirmOpen = ref(false)
const create = useMutation({
  mutationFn: () =>
    trpc.rollouts.create.mutate({
      component: form.component,
      version: form.version,
      targets: chosen.value.map((c) => ({deploymentId: c.deploymentId, wave: waveOf[c.deploymentId]!})),
    }),
  onSuccess: (r) => {
    confirmOpen.value = false
    selectedId.value = r.id
    reload()
  },
})
const pause = useMutation({mutationFn: (id: string) => trpc.rollouts.pause.mutate({id}), onSettled: reload})
const resume = useMutation({mutationFn: (id: string) => trpc.rollouts.resume.mutate({id}), onSettled: reload})
const cancelOpen = ref(false)
const cancel = useMutation({
  mutationFn: (id: string) => trpc.rollouts.cancel.mutate({id}),
  onSuccess: () => (cancelOpen.value = false),
  onSettled: reload,
})
const openTaskId = ref<string | null>(null)

const STATUS_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'neutral'> = {
  running: 'warn',
  paused: 'warn',
  succeeded: 'ok',
  failed: 'bad',
  cancelled: 'neutral',
  pending: 'neutral',
  skipped: 'neutral',
}
const selectClass = 'h-9 rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted'
</script>

<template>
  <PageHeader
    title="Rollouts"
    description="Update a component on many deployments at once, in waves. Each wave starts only once every deployment in the one before has updated and is healthy. Pinned deployments are left out."
  />

  <div class="grid gap-6 xl:grid-cols-2">
    <Card title="New rollout" :description="active ? 'One rollout at a time: finish or cancel the current one first.' : undefined" flush>
      <div class="flex flex-wrap items-end gap-3 border-b border-border px-4 py-3">
        <label class="text-sm">
          <span class="mb-1 block text-xs text-fg-muted">Component</span>
          <select v-model="form.component" :class="selectClass">
            <option v-for="c in deployable" :key="c.key" :value="c.key">{{ c.name }}</option>
          </select>
        </label>
        <label class="text-sm">
          <span class="mb-1 block text-xs text-fg-muted">Version</span>
          <span class="flex gap-1">
            <select v-model="form.version" :class="selectClass">
              <option v-for="v in versionsOf" :key="v" :value="v">{{ v }}</option>
            </select>
            <Button variant="secondary" size="icon" class="h-9 w-9" title="Check for newly published versions" :loading="versions.isFetching.value" @click="refreshVersions">
              <RefreshCw v-if="!versions.isFetching.value" class="size-4" />
            </Button>
          </span>
        </label>
        <Button class="ml-auto" :disabled="!!active || !chosen.length" @click="(confirmOpen = true), create.reset()">
          <Rocket class="size-4" />Start rollout ({{ chosen.length }})
        </Button>
      </div>
      <div v-if="upcoming.length" class="space-y-1 border-b border-border px-4 py-3">
        <p class="text-xs text-fg-muted">
          On its way: a release is built and checked on GitHub before it can be rolled out. It's added to the list as soon as it's published.
        </p>
        <div class="divide-y divide-border rounded border border-border">
          <ImageBuild v-for="b in upcoming" :key="b.id" :build="b" />
        </div>
        <p v-if="upcoming.some((b) => b.status === 'passed')" class="text-xs text-fg-muted">
          Published but not listed yet: GitHub's registry can take a minute. <button type="button" class="underline" @click="refreshVersions">Check again</button>
        </p>
      </div>
      <p v-if="versions.data.value?.[form.component]?.error" class="px-4 py-3 text-sm text-bad">{{ versions.data.value[form.component]!.error }}</p>
      <Empty v-else-if="plan.data.value && !plan.data.value.length" title="No deployment runs this component yet" />
      <table v-else-if="plan.data.value" class="w-full text-sm">
        <thead class="border-b border-border text-left text-xs text-fg-muted">
          <tr>
            <th class="w-8 py-2 pl-4">
              <input
                type="checkbox"
                class="size-4 align-middle"
                :title="allPicked ? 'Leave every deployment out' : 'Include every deployment'"
                :checked="allPicked"
                :indeterminate="somePicked"
                :disabled="!selectable.length"
                @change="pickAll(!allPicked)"
              />
            </th>
            <th class="px-4 py-2 font-medium">Deployment <span class="font-normal">({{ chosen.length }} of {{ selectable.length }})</span></th>
            <th class="px-4 py-2 font-medium">Server</th><th class="px-4 py-2 font-medium">Running</th><th class="px-4 py-2 font-medium">Wave</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="c in plan.data.value"
            :key="c.deploymentId"
            class="border-b border-border last:border-0"
            :class="c.excluded || !picked[c.deploymentId] ? 'text-fg-muted' : ''"
          >
            <td class="py-2 pl-4">
              <input
                v-if="!c.excluded"
                v-model="picked[c.deploymentId]"
                type="checkbox"
                class="size-4 align-middle"
                :aria-label="`Include ${c.codename}`"
              />
            </td>
            <td class="px-4 py-2"><RouterLink :to="`/deployments/${c.codename}`" class="font-mono hover:underline">{{ c.codename }}</RouterLink></td>
            <td class="px-4 py-2 text-xs">{{ c.serverName }}</td>
            <td class="px-4 py-2 font-mono text-xs">{{ c.version ?? '—' }}</td>
            <td class="px-4 py-2">
              <span v-if="c.excluded" class="text-xs">{{ c.excluded }}</span>
              <span v-else-if="!picked[c.deploymentId]" class="text-xs">left out</span>
              <select v-else v-model.number="waveOf[c.deploymentId]" class="h-7 rounded-md border border-border bg-panel px-2 text-xs">
                <option v-for="w in 3" :key="w" :value="w">wave {{ w }}</option>
              </select>
            </td>
          </tr>
        </tbody>
      </table>
    </Card>

    <Card v-if="detail.data.value" :title="`${detail.data.value.componentName} → ${detail.data.value.version}`" :description="`Started by ${detail.data.value.createdBy} ${ago(detail.data.value.createdAt)}`" flush>
      <template #actions>
        <Badge :tone="STATUS_TONE[detail.data.value.status]">{{ detail.data.value.status }}</Badge>
        <Button v-if="detail.data.value.status === 'running'" size="sm" variant="secondary" :loading="pause.isPending.value" @click="pause.mutate(detail.data.value.id)"><Pause class="size-3.5" />Pause</Button>
        <Button v-if="detail.data.value.status === 'paused'" size="sm" :loading="resume.isPending.value" @click="resume.mutate(detail.data.value.id)"><Play class="size-3.5" />Resume</Button>
        <Button v-if="['running', 'paused'].includes(detail.data.value.status)" size="sm" variant="danger" @click="(cancelOpen = true), cancel.reset()"><X class="size-3.5" />Cancel</Button>
      </template>
      <p v-if="detail.data.value.error" class="border-b border-border px-4 py-2 text-sm" :class="detail.data.value.status === 'failed' ? 'text-bad' : 'text-warn'">{{ detail.data.value.error }}</p>
      <div v-for="[wave, targets] in waves" :key="wave" class="border-b border-border last:border-0">
        <h3 class="bg-muted/40 px-4 py-1.5 text-xs font-medium text-fg-muted">Wave {{ wave }}</h3>
        <ul class="divide-y divide-border">
          <li v-for="t in targets" :key="t.deploymentId" class="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
            <RouterLink :to="`/deployments/${t.codename}`" class="font-mono hover:underline">{{ t.codename }}</RouterLink>
            <span class="text-xs text-fg-muted">{{ t.serverName }} · from {{ t.fromVersion ?? '?' }}</span>
            <Badge class="ml-auto" :tone="STATUS_TONE[t.status]">{{ t.status }}</Badge>
            <Button v-if="t.taskId" size="sm" variant="ghost" @click="openTaskId = t.taskId">Log</Button>
            <p v-if="t.error" class="w-full text-xs" :class="t.status === 'failed' ? 'text-bad' : 'text-fg-muted'">{{ t.error }}</p>
          </li>
        </ul>
      </div>
      <p v-if="pause.error.value || resume.error.value" class="px-4 py-2 text-sm text-bad">{{ errorMessage(pause.error.value ?? resume.error.value) }}</p>
    </Card>
  </div>

  <Card v-if="list.data.value?.length" title="History" class="mt-6" flush>
    <ul class="divide-y divide-border">
      <li v-for="r in list.data.value" :key="r.id" class="flex cursor-pointer flex-wrap items-center gap-3 px-4 py-2 text-sm hover:bg-muted/60" @click="selectedId = r.id">
        <Badge :tone="STATUS_TONE[r.status]">{{ r.status }}</Badge>
        <span class="font-medium">{{ r.componentName }} → {{ r.version }}</span>
        <span class="text-xs text-fg-muted">
          {{ r.counts.succeeded }}/{{ r.counts.total }} updated{{ r.counts.failed ? `, ${r.counts.failed} failed` : '' }}{{ r.counts.skipped ? `, ${r.counts.skipped} skipped` : '' }}
        </span>
        <span class="ml-auto text-xs text-fg-muted">{{ r.createdBy }} · {{ ago(r.createdAt) }}</span>
      </li>
    </ul>
  </Card>

  <Modal v-model:open="confirmOpen" :title="`Update ${chosen.length} deployment${chosen.length === 1 ? '' : 's'} to ${form.version}?`">
    <div class="space-y-2 text-sm">
      <p v-for="w in chosenWaves" :key="w">
        <span class="font-medium">Wave {{ w }}:</span>
        <span class="font-mono text-xs"> {{ chosen.filter((c) => waveOf[c.deploymentId] === w).map((c) => c.codename).join(', ') }}</span>
      </p>
      <p v-if="form.component === 'backend'" class="text-fg-muted">Each backend's database is backed up before its update, and its migrations run.</p>
      <p class="text-fg-muted">If a deployment fails, the rest of its wave finishes and later waves don't start. Nothing is rolled back on its own.</p>
      <p v-if="create.error.value" class="text-bad">{{ errorMessage(create.error.value) }}</p>
    </div>
    <div class="mt-4 flex justify-end gap-2">
      <Button variant="ghost" @click="confirmOpen = false">Back</Button>
      <Button :loading="create.isPending.value" @click="create.mutate()"><Rocket class="size-4" />Start</Button>
    </div>
  </Modal>

  <Modal v-model:open="cancelOpen" title="Cancel the rollout?">
    <p class="text-sm">Deployments not yet updated are skipped. Updates already running finish. Deployments already updated stay on the new version.</p>
    <p v-if="cancel.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(cancel.error.value) }}</p>
    <div class="mt-4 flex justify-end gap-2">
      <Button variant="ghost" @click="cancelOpen = false">Keep going</Button>
      <Button variant="danger" :loading="cancel.isPending.value" @click="cancel.mutate(detail.data.value!.id)">Cancel rollout</Button>
    </div>
  </Modal>

  <TaskModal v-model:task-id="openTaskId" @finished="reload" />
</template>
