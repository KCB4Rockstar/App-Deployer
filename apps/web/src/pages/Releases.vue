<script setup lang="ts">
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {ExternalLink, RefreshCw, Tag, Layers} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'
import Modal from '@/components/ui/Modal.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'
import ImageBuild from '@/components/ImageBuild.vue'
import ReleaseManyDialog from '@/components/ReleaseManyDialog.vue'

type Bump = 'major' | 'minor' | 'patch'
const qc = useQueryClient()
const fresh = ref(false)
const q = useQuery({queryKey: ['releases.list'], queryFn: () => trpc.releases.list.query({fresh: fresh.value}), staleTime: 60_000})
async function reload() {
  fresh.value = true
  await q.refetch()
  fresh.value = false
}
type Repo = NonNullable<typeof q.data.value>['repos'][number]

// ---- image builds (GitHub Actions): checked often while one runs or a release was just made, else once a minute
const justReleased = ref(0)
const builds = useQuery({
  queryKey: ['releases.builds'],
  queryFn: () => trpc.releases.builds.query(),
  refetchInterval: (query): number => {
    const running = query.state.data?.repos.some((r) => r.builds.some((b) => b.status === 'running' || b.status === 'queued'))
    return running || Date.now() - justReleased.value < 120_000 ? 5_000 : 60_000
  },
})
const buildsOf = (key: string) => builds.data.value?.repos.find((r) => r.key === key)

const backendLatest = computed(() => {
  const b = q.data.value?.repos.find((r) => r.key === 'backend')
  return b && 'latest' in b ? b.latest : null
})

function next(v: string, bump: Bump) {
  const [a, b, c] = v.split('.').map(Number) as [number, number, number]
  return bump === 'major' ? `${a + 1}.0.0` : bump === 'minor' ? `${a}.${b + 1}.0` : `${a}.${b}.${c + 1}`
}
const bumps: {key: Bump; label: string; means: string}[] = [
  {key: 'patch', label: 'Patch', means: 'Fixes only; nothing added to or changed in what callers use.'},
  {key: 'minor', label: 'Minor', means: 'Adds something (routes, fields, migrations, screens); everything that worked still works.'},
  {key: 'major', label: 'Major', means: 'Removes or changes something callers rely on; front ends or scripts may need updating with it.'},
]

// ---- the release form
const releasing = ref<Repo | null>(null)
const open = computed({get: () => !!releasing.value, set: (v) => !v && (releasing.value = null)})
/** The API's limit for a release title. */
const TITLE_MAX = 120
const titleLength = computed(() => form.value.title.trim().length)
const form = ref({bump: 'patch' as Bump, title: '', notes: '', requires: '' as string, confirm: ''})
watch(releasing, (r) => {
  if (!r || !('latest' in r)) return
  // The latest commit's first line names the release; one past the title's limit is shortened at a word, and kept whole in the notes.
  const subject = (r.commits[0]?.message ?? '').split('\n')[0]!.trim()
  const long = subject.length > TITLE_MAX
  const title = long ? subject.slice(0, TITLE_MAX - 1).replace(/\s+\S*$/, '') + '…' : subject
  form.value = {bump: r.suggest?.bump ?? 'patch', title, notes: long ? subject : '', requires: r.kind === 'spa' ? (backendLatest.value ?? '') : '', confirm: ''}
  create.reset()
})
const version = computed(() => (releasing.value && 'base' in releasing.value && releasing.value.base ? next(releasing.value.base, form.value.bump) : ''))
const create = useMutation({
  mutationFn: () => {
    const r = releasing.value!
    if (!('commits' in r)) throw new Error('Nothing to release')
    return trpc.releases.create.mutate({
      component: r.key,
      bump: form.value.bump,
      version: version.value,
      head: r.commits[0]!.sha,
      title: form.value.title.trim(),
      notes: form.value.notes,
      requiresBackend: r.kind === 'spa' && /^\d+\.\d+\.\d+$/.test(form.value.requires.trim()) ? form.value.requires.trim() : null,
    })
  },
  onSuccess: () => {
    justReleased.value = Date.now()
    void qc.invalidateQueries({queryKey: ['releases.list']})
    void qc.invalidateQueries({queryKey: ['releases.builds']})
  },
})
const done = computed(() => create.data.value)

// ---- several releases at once (made on the dashboard, so they carry on when the page is left)
const manyOpen = ref(false)
const batch = useQuery({
  queryKey: ['releases.batch'],
  queryFn: () => trpc.releases.batch.query(),
  refetchInterval: (query): number => (query.state.data?.running ? 4_000 : 60_000),
})
watch(
  () => batch.data.value?.running,
  (now, before) => {
    if (before && !now) void reload()
  },
)
function batchStarted() {
  justReleased.value = Date.now()
  void batch.refetch()
}
const clearBatch = useMutation({mutationFn: () => trpc.releases.batchClear.mutate(), onSuccess: () => batch.refetch()})
const BATCH_TONE = {waiting: 'neutral', releasing: 'warn', building: 'warn', passed: 'ok', failed: 'bad', skipped: 'neutral'} as const
const BATCH_LABEL = {waiting: 'waiting', releasing: 'tagging', building: 'building image', passed: 'released', failed: 'failed', skipped: 'not released'} as const
/** The image build of a batch release, from the builds list (it shows the step it's on). */
const batchBuild = (key: string, version: string) => buildsOf(key)?.builds.find((b) => b.ref === `v${version}`)
/** The build of the release just made, once GitHub has started it. */
const doneBuild = computed(() => (done.value && releasing.value ? buildsOf(releasing.value.key)?.builds.find((b) => b.ref === `v${done.value!.version}`) : undefined))
</script>

<template>
  <PageHeader
    title="Releases"
    description="What has landed in each repo since its last release, and making the next one: the tag vX.Y.Z on the branch's latest commit, which the repo's image workflow builds, checks and publishes. Nothing is committed for a release. Rollouts then take it to deployments."
  >
    <Button variant="secondary" :loading="q.isFetching.value" @click="reload"><RefreshCw class="size-4" />Check again</Button>
    <Button v-if="q.data.value?.token" :disabled="!!batch.data.value?.running" :title="batch.data.value?.running ? 'Several releases are being made already' : undefined" @click="manyOpen = true">
      <Layers class="size-4" />Release several…
    </Button>
  </PageHeader>
  <ReleaseManyDialog v-model:open="manyOpen" :repos="q.data.value?.repos ?? []" :backend-latest="backendLatest" @started="batchStarted" />

  <Card v-if="batch.data.value" :title="batch.data.value.running ? 'Releasing several' : 'Several releases'" :description="`Started by ${batch.data.value.startedBy} ${ago(batch.data.value.startedAt)}`" class="mb-4" flush>
    <template #actions>
      <Button v-if="!batch.data.value.running" size="sm" variant="ghost" :loading="clearBatch.isPending.value" @click="clearBatch.mutate()">Dismiss</Button>
    </template>
    <ul class="divide-y divide-border">
      <li v-for="it in batch.data.value.items" :key="it.component" class="space-y-1.5 px-4 py-2.5 text-sm">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-medium">{{ it.name }}</span>
          <span class="font-mono text-xs">v{{ it.version }}</span>
          <a v-if="it.url" :href="it.url" target="_blank" rel="noopener" class="inline-flex items-center gap-1 text-xs underline">release<ExternalLink class="size-3" /></a>
          <a v-if="it.buildUrl" :href="it.buildUrl" target="_blank" rel="noopener" class="inline-flex items-center gap-1 text-xs underline">build<ExternalLink class="size-3" /></a>
          <Badge class="ml-auto" :tone="BATCH_TONE[it.state]">{{ BATCH_LABEL[it.state] }}</Badge>
        </div>
        <div v-if="it.state === 'building' && batchBuild(it.component, it.version)" class="rounded border border-border">
          <ImageBuild :build="batchBuild(it.component, it.version)!" />
        </div>
        <p v-if="it.error" class="text-xs" :class="it.state === 'failed' ? 'text-bad' : 'text-fg-muted'">{{ it.error }}</p>
      </li>
    </ul>
  </Card>

  <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
  <Card v-else-if="q.data.value && !q.data.value.token">
    <Empty title="No GitHub token yet" body="Releases are read from and made on GitHub. Add a fine-grained token with Contents: read and write and Actions: read on the component repos in Settings → Deploy." />
    <div class="mt-3 text-center"><RouterLink :to="{name: 'settings', params: {tab: 'deploy'}}" class="text-sm underline">Open Settings → Deploy</RouterLink></div>
  </Card>

  <div v-else class="space-y-4">
    <Card v-for="r in q.data.value?.repos" :key="r.key" flush>
      <header class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-3">
        <span class="font-medium">{{ r.name }}</span>
        <a v-if="'url' in r && r.url" :href="r.url" target="_blank" rel="noopener" class="inline-flex items-center gap-1 font-mono text-xs text-fg-muted hover:underline">{{ r.repo }}<ExternalLink class="size-3" /></a>
        <span v-else class="font-mono text-xs text-fg-muted">{{ r.repo }}</span>
        <Badge v-if="'latest' in r && r.latest" tone="neutral"><Tag class="size-3" />v{{ r.latest }}</Badge>
        <Badge v-if="'branch' in r && r.branch" :tone="'defaultBranch' in r && r.branch === r.defaultBranch ? 'ok' : 'warn'" :title="'defaultBranch' in r && r.branch !== r.defaultBranch ? `Releases come from ${r.branch} until it's merged into ${r.defaultBranch}, which has no image workflow yet` : 'The release branch'">
          from {{ r.branch }}
        </Badge>
        <div class="ml-auto flex items-center gap-2">
          <span v-if="'ahead' in r && r.latest" class="text-xs text-fg-muted">{{ r.ahead ? `${r.ahead} commit${r.ahead > 1 ? 's' : ''} since v${r.latest}` : 'nothing new' }}</span>
          <Button
            v-if="'branch' in r && r.branch"
            size="sm"
            :disabled="!!r.error || ('ahead' in r && !!r.latest && !r.ahead) || ('canPush' in r && r.canPush === false)"
            :title="'canPush' in r && r.canPush === false ? `The GitHub token can't write to ${r.repo}` : undefined"
            @click="releasing = r"
          >Release…</Button>
        </div>
      </header>
      <div class="space-y-2 px-4 py-3 text-sm">
        <p v-if="r.error" class="text-bad">{{ r.error }}</p>
        <p v-if="'blocked' in r && r.blocked" class="text-warn">{{ r.blocked }}</p>
        <p v-if="'canPush' in r && r.canPush === false" class="text-xs text-warn">The token can read {{ r.repo }} but not write to it, so releasing is off.</p>
        <p v-if="'packageVersion' in r && !r.tagOnly && r.packageVersion && r.latest && r.packageVersion !== r.latest" class="text-xs text-fg-muted">
          package.json on {{ r.branch }} says {{ r.packageVersion }}; the last tag is v{{ r.latest }}.
        </p>
        <p v-if="r.running.length" class="text-xs text-fg-muted">
          Running:
          <span v-for="(x, i) in [...r.running].sort((a, b) => b.clients - a.clients)" :key="x.version">
            {{ i ? ' · ' : '' }}<span class="font-mono">{{ x.version }}</span> on {{ x.clients }} deployment{{ x.clients > 1 ? 's' : '' }}
          </span>
        </p>
        <template v-if="'commits' in r && r.commits.length">
          <p v-if="r.suggest" class="text-xs"><span class="font-medium">Suggests {{ r.suggest.bump }}:</span> <span class="text-fg-muted">{{ r.suggest.why }}</span></p>
          <ul class="max-h-56 overflow-y-auto rounded border border-border">
            <li v-for="c in r.commits" :key="c.sha" class="flex items-baseline gap-3 border-b border-border px-3 py-1.5 last:border-0">
              <a :href="c.url" target="_blank" rel="noopener" class="font-mono text-xs text-fg-muted hover:underline">{{ c.sha }}</a>
              <span class="min-w-0 flex-1 truncate">{{ c.message }}</span>
              <span class="shrink-0 text-xs text-fg-muted">{{ c.author }}<template v-if="c.date"> · {{ ago(c.date) }}</template></span>
            </li>
          </ul>
          <a v-if="r.compareUrl" :href="r.compareUrl" target="_blank" rel="noopener" class="inline-flex items-center gap-1 text-xs underline">Full diff on GitHub<ExternalLink class="size-3" /></a>
        </template>
        <div v-if="buildsOf(r.key)" class="pt-1">
          <div class="mb-1 flex items-center gap-2">
            <span class="text-xs font-medium text-fg-muted">Image builds</span>
            <a :href="buildsOf(r.key)!.actionsUrl" target="_blank" rel="noopener" class="ml-auto inline-flex items-center gap-1 text-xs underline">All builds on GitHub<ExternalLink class="size-3" /></a>
          </div>
          <p v-if="buildsOf(r.key)!.error" class="text-xs text-warn">{{ buildsOf(r.key)!.error }}</p>
          <p v-else-if="!buildsOf(r.key)!.builds.length" class="text-xs text-fg-muted">No builds yet.</p>
          <div v-else class="divide-y divide-border rounded border border-border">
            <ImageBuild v-for="b in buildsOf(r.key)!.builds.slice(0, 3)" :key="b.id" :build="b" />
          </div>
        </div>
      </div>
    </Card>
    <p v-if="q.isLoading.value" class="text-sm text-fg-muted">Reading the repos on GitHub…</p>
  </div>

  <Modal v-model:open="open" :title="releasing ? `Release ${releasing.name}` : ''" wide>
    <template v-if="releasing && 'commits' in releasing">
      <div v-if="done" class="space-y-3 text-sm">
        <p>
          <Badge tone="ok">v{{ done.version }}</Badge> is tagged on {{ done.branch }} (commit <span class="font-mono">{{ done.sha }}</span>). The image workflow builds it now; once it
          passes, the version shows up in deploys and Rollouts.
        </p>
        <div class="rounded border border-border">
          <ImageBuild v-if="doneBuild" :build="doneBuild" />
          <p v-else class="px-3 py-2 text-xs text-fg-muted">Waiting for GitHub to start the build…</p>
        </div>
        <a :href="done.url" target="_blank" rel="noopener" class="inline-flex items-center gap-1 underline">The release on GitHub<ExternalLink class="size-3" /></a>
        <div class="flex justify-end"><Button variant="secondary" @click="releasing = null">Close</Button></div>
      </div>
      <form v-else class="space-y-4" @submit.prevent="create.mutate()">
        <div>
          <p class="mb-1.5 text-xs font-medium text-fg-muted">Kind of release</p>
          <div class="grid gap-2 sm:grid-cols-3">
            <label
              v-for="b in bumps"
              :key="b.key"
              :class="['cursor-pointer rounded-md border p-2.5 text-xs', form.bump === b.key ? 'border-accent bg-accent/5' : 'border-border hover:bg-muted']"
            >
              <input v-model="form.bump" type="radio" :value="b.key" class="sr-only" />
              <span class="flex items-center justify-between">
                <span class="text-sm font-medium">{{ b.label }}</span>
                <span class="font-mono">{{ releasing.base ? next(releasing.base, b.key) : '' }}</span>
              </span>
              <span class="mt-1 block text-fg-muted">{{ b.means }}</span>
              <span v-if="releasing.suggest?.bump === b.key" class="mt-1 block font-medium">Suggested</span>
            </label>
          </div>
        </div>
        <Field label="Title" hint="One line: what this release is for. It names the commit and the release.">
          <Input v-model="form.title" />
          <p class="mt-1 text-right text-xs" :class="titleLength > TITLE_MAX ? 'text-bad' : 'text-fg-muted'">
            {{ titleLength }} / {{ TITLE_MAX }}{{ titleLength > TITLE_MAX ? ' (shorten it; the rest can go in the notes)' : '' }}
          </p>
        </Field>
        <Field label="Notes" hint="Optional. Markdown. The commits since the last release are listed under it.">
          <textarea v-model="form.notes" rows="4" class="w-full rounded-md border border-border bg-panel px-3 py-2 text-sm outline-none focus:border-fg-muted" />
        </Field>
        <Field v-if="releasing.kind === 'spa'" label="Needs vec-core-backend" hint="The oldest backend this front end works with. Leave empty if any will do.">
          <Input v-model="form.requires" mono placeholder="0.9.2" />
        </Field>
        <p class="text-xs text-fg-muted">
          <template v-if="releasing.tagOnly">
            This tags the latest commit on <span class="font-mono">{{ releasing.branch }}</span> of {{ releasing.repo }} <span class="font-mono">v{{ version }}</span> (only if
            nothing else landed meanwhile) and publishes the release on GitHub. Nothing is committed. A tag can't be taken back once the image is published.
          </template>
          <template v-else>
            {{ releasing.branch }}'s image workflow still checks the tag against package.json, so this commits the version bump to
            <span class="font-mono">{{ releasing.branch }}</span> of {{ releasing.repo }} (only if nothing else landed meanwhile), tags it
            <span class="font-mono">v{{ version }}</span> and publishes the release on GitHub. Merge dev into master to release with a tag only. A tag can't be taken
            back once the image is published.
          </template>
        </p>
        <Field :label="`Type ${version} to confirm`">
          <Input v-model="form.confirm" mono autocomplete="off" />
        </Field>
        <p v-if="create.error.value" class="text-sm text-bad">{{ errorMessage(create.error.value) }}</p>
        <div class="flex justify-end gap-2">
          <Button variant="secondary" @click="releasing = null">Cancel</Button>
          <Button type="submit" :loading="create.isPending.value" :disabled="form.confirm.trim() !== version || titleLength < 3 || titleLength > TITLE_MAX">Release v{{ version }}</Button>
        </div>
      </form>
    </template>
  </Modal>
</template>
