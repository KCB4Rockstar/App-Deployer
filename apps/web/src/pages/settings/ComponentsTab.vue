<script setup lang="ts">
import {computed, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {FileDown, RefreshCw} from 'lucide-vue-next'
import {downloadAppGuide} from '@/lib/appGuide'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import AppComponentDialog from './AppComponentDialog.vue'

// Apps come from GitHub: every repo you own that the token sees, and the ones made deployable here. A repo becomes
// deployable from its deployer.json (the app guide, docs/APP-GUIDE.md, downloadable here); unticking it removes the app once nothing runs it.
const qc = useQueryClient()
const fresh = ref(false)
const gh = useQuery({queryKey: ['components.github'], queryFn: () => trpc.components.github.query({fresh: fresh.value}), staleTime: 60_000})
type Repo = NonNullable<typeof gh.data.value>['repos'][number]
type Comp = NonNullable<Repo['app']>['components'][number]

const refresh = async () => {
  fresh.value = true
  await gh.refetch()
  fresh.value = false
}
const done = () => {
  qc.invalidateQueries({queryKey: ['components.github']})
  qc.invalidateQueries({queryKey: ['components.apps']})
  qc.invalidateQueries({queryKey: ['releases.list']})
}
const actionError = ref<{repo: string; message: string} | null>(null)
const fail = (repo: string) => (e: unknown) => (actionError.value = {repo, message: errorMessage(e)})

const enable = useMutation({mutationFn: (repo: string) => trpc.components.enable.mutate({repo}), onSuccess: done})
const disable = useMutation({mutationFn: (id: string) => trpc.components.disable.mutate({id}), onSuccess: done})
const sync = useMutation({mutationFn: (id: string) => trpc.components.sync.mutate({id}), onSuccess: done})

function toggle(r: Repo, on: boolean, box: HTMLInputElement) {
  actionError.value = null
  if (on) return enable.mutate(r.repo, {onError: (e) => ((box.checked = false), fail(r.repo)(e))})
  if (!r.app) return
  if (!confirm(`Stop deploying ${r.app.name}? The app and its components are removed from the dashboard (the repo is left alone). Tick it again to bring it back.`)) {
    box.checked = true
    return
  }
  disable.mutate(r.app.id, {onError: (e) => ((box.checked = true), fail(r.repo)(e))})
}

const repos = computed(() => gh.data.value?.repos.filter((r) => !r.archived) ?? [])
const deployable = computed(() => repos.value.filter((r) => r.app))
const ready = computed(() => repos.value.filter((r) => !r.app && r.hasManifest))
const imageOnly = computed(() => repos.value.filter((r) => !r.app && !r.hasManifest && r.hasWorkflow))
const others = computed(() => repos.value.filter((r) => !r.app && !r.hasManifest && !r.hasWorkflow))
const busy = computed(() => enable.isPending.value || disable.isPending.value || sync.isPending.value)

function removeOrphan(o: {id: string; name: string; repo: string | null}) {
  if (confirm(`Remove ${o.name} from the dashboard? (Its repo isn't touched.)`)) disable.mutate(o.id, {onError: fail(o.repo ?? o.id)})
}

const dialog = ref<{open: boolean; app: {id: string; key: string; name: string} | null; component: Comp | null}>({open: false, app: null, component: null})
const kindLabel = (k: string) => ({service: 'Service', worker: 'Worker'})[k] ?? k
const short = (repo: string) => repo.split('/')[1]
</script>

<template>
  <div class="space-y-4">
    <Card
      title="Apps from GitHub"
      description="Your GitHub repos, as the token in Settings → Deploy → Release notes sees them. Tick one to make it deployable: its deployer.json (at the root of its default branch) says what to run. Untick it to remove the app again, once no deployment of it is left. The app guide says how to convert a repo (give it to whoever, or whichever AI, edits the repo)."
    >
      <template #actions>
        <Button size="sm" variant="ghost" title="Download docs/APP-GUIDE.md: how to make a repo deployable here" @click="downloadAppGuide"><FileDown class="size-3.5" />App guide</Button>
        <Button size="sm" variant="secondary" :loading="gh.isFetching.value" @click="refresh"><RefreshCw class="size-3.5" />Check GitHub</Button>
      </template>
      <p v-if="gh.isLoading.value" class="text-sm text-fg-muted">Reading your repos…</p>
      <p v-else-if="gh.data.value && !gh.data.value.token" class="text-sm text-warn">
        No GitHub token yet. Add one in Settings → Deploy → Release notes (read access to your repos' contents and metadata; write for releases).
      </p>
      <p v-else-if="gh.data.value?.error" class="text-sm text-bad">{{ gh.data.value.error }}</p>
      <p v-else-if="gh.error.value" class="text-sm text-bad">{{ errorMessage(gh.error.value) }}</p>
      <p v-else class="text-sm text-fg-muted">
        {{ deployable.length }} deployable, {{ ready.length }} ready to add, {{ repos.length }} repos in all.
      </p>
    </Card>

    <!-- Deployable: the apps. -->
    <Card v-for="r in deployable" :key="r.repo" :title="r.app!.name" flush>
      <template #actions>
        <Button
          size="sm"
          :variant="r.app!.changed ? 'primary' : 'secondary'"
          :loading="sync.isPending.value && sync.variables.value === r.app!.id"
          :disabled="busy"
          :title="r.app!.changed ? 'deployer.json on GitHub has changed since this app was set up from it' : 'Read deployer.json again'"
          @click="(actionError = null), sync.mutate(r.app!.id, {onError: fail(r.repo)})"
        >
          {{ r.app!.changed ? 'Update from GitHub (changed)' : 'Update from GitHub' }}
        </Button>
        <label class="flex items-center gap-2 text-sm" :title="r.app!.deployments ? 'Remove its deployments first' : 'Untick to stop deploying it'">
          <input type="checkbox" checked :disabled="busy || r.app!.deployments > 0" @change="toggle(r, ($event.target as HTMLInputElement).checked, $event.target as HTMLInputElement)" />
          Deployable
        </label>
      </template>
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 text-xs text-fg-muted">
        <a :href="r.url" target="_blank" rel="noopener" class="font-mono text-fg hover:underline">{{ r.repo }}</a>
        <Badge v-if="r.private">private</Badge>
        <span>key <span class="font-mono text-fg">{{ r.app!.key }}</span></span>
        <span>{{ r.app!.deployments }} deployment{{ r.app!.deployments === 1 ? '' : 's' }}</span>
        <span v-if="!r.hasManifest" class="text-warn">no deployer.json on GitHub any more</span>
        <span v-else-if="r.manifestError" class="text-bad">{{ r.manifestError }}</span>
        <span v-if="!r.hasWorkflow" class="text-warn">no .github/workflows/image.yml, so releases build no image</span>
      </div>
      <p v-if="r.description" class="border-b border-border px-4 py-2 text-sm text-fg-muted">{{ r.description }}</p>
      <table v-if="r.app!.components.length" class="w-full text-sm">
        <tbody>
          <tr v-for="c in r.app!.components" :key="c.id" class="border-b border-border align-top last:border-0">
            <td class="px-4 py-2">
              <span class="font-medium">{{ c.name }}</span>
              <Badge v-if="c.required" class="ml-2">required</Badge>
              <div class="font-mono text-xs text-fg-muted">{{ c.key }} · {{ kindLabel(c.kind) }}</div>
            </td>
            <td class="px-4 py-2 font-mono text-xs">{{ c.image ?? '—' }}</td>
            <td class="space-y-0.5 px-4 py-2 text-xs text-fg-muted">
              <div v-if="c.kind === 'service'">
                port <span class="font-mono text-fg">{{ c.port }}</span>, health <span class="font-mono text-fg">{{ c.healthPath ?? 'connects' }}</span>, prefix
                <span class="font-mono text-fg">{{ c.defaultPrefix }}</span>
              </div>
              <div v-if="c.migrateCommand?.length">migrate: <span class="font-mono text-fg">{{ c.migrateCommand.join(' ') }}</span></div>
              <div v-if="c.volumes.length">keeps <span class="font-mono text-fg">{{ c.volumes.join(', ') }}</span></div>
              <div v-if="c.serverFolders.length">
                reads <span class="font-mono text-fg">{{ c.serverFolders.map((f) => `${f.host} → ${f.path}`).join(', ') }}</span>
              </div>
              <div v-if="c.needsDatabase">gets DATABASE_URL</div>
            </td>
            <td class="px-4 py-2 text-right">
              <Button size="sm" variant="ghost" title="Change it here (Update from GitHub puts deployer.json's values back)" @click="dialog = {open: true, app: r.app!, component: c}">
                Edit
              </Button>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="actionError?.repo === r.repo" class="px-4 py-2 text-sm text-bad">{{ actionError.message }}</p>
    </Card>

    <!-- Apps whose repo GitHub doesn't show. -->
    <Card
      v-if="gh.data.value?.orphans.length"
      title="Not found on GitHub"
      description="Apps whose repo the token can't see: deleted, renamed out of reach, or not among a fine-grained token's repositories. They still deploy; Update from GitHub needs the repo."
      flush
    >
      <table class="w-full text-sm">
        <tbody>
          <tr v-for="o in gh.data.value.orphans" :key="o.id" class="border-b border-border last:border-0">
            <td class="px-4 py-2 font-medium">{{ o.name }}</td>
            <td class="px-4 py-2 font-mono text-xs text-fg-muted">{{ o.repo ?? 'no repo linked' }}</td>
            <td class="px-4 py-2 text-xs text-fg-muted">{{ o.deployments }} deployment{{ o.deployments === 1 ? '' : 's' }}</td>
            <td class="px-4 py-2 text-right">
              <Button
                size="sm"
                variant="ghost"
                :disabled="busy || o.deployments > 0"
                @click="removeOrphan(o)"
              >
                Remove
              </Button>
            </td>
          </tr>
        </tbody>
      </table>
    </Card>

    <!-- Repos with a deployer.json: tick to add. -->
    <Card v-if="ready.length" title="Ready to deploy" description="These have a deployer.json. Tick one to make it an app." flush>
      <table class="w-full text-sm">
        <tbody>
          <tr v-for="r in ready" :key="r.repo" class="border-b border-border align-top last:border-0">
            <td class="w-32 px-4 py-2">
              <label class="flex items-center gap-2" :title="r.manifestError ?? 'Make it deployable'">
                <input type="checkbox" :disabled="busy || !!r.manifestError" @change="toggle(r, ($event.target as HTMLInputElement).checked, $event.target as HTMLInputElement)" />
                Deployable
              </label>
            </td>
            <td class="px-4 py-2">
              <div class="font-medium">{{ r.manifest?.name ?? short(r.repo) }}</div>
              <a :href="r.url" target="_blank" rel="noopener" class="font-mono text-xs text-fg-muted hover:underline">{{ r.repo }}</a>
              <Badge v-if="r.private" class="ml-2">private</Badge>
              <p v-if="r.manifestError" class="mt-1 text-xs text-bad">{{ r.manifestError }}</p>
              <p v-else-if="!r.hasWorkflow" class="mt-1 text-xs text-warn">No .github/workflows/image.yml: a release won't build its image.</p>
              <p v-if="actionError?.repo === r.repo" class="mt-1 text-xs text-bad">{{ actionError.message }}</p>
            </td>
            <td class="px-4 py-2 text-xs text-fg-muted">
              {{ r.manifest?.components.length ?? 0 }} component{{ r.manifest?.components.length === 1 ? '' : 's' }}<span v-if="r.manifest?.components.some((c) => c.database)">, a database</span>
            </td>
          </tr>
        </tbody>
      </table>
    </Card>

    <Card v-if="imageOnly.length" title="Builds an image, no deployer.json" description="They have an image workflow but nothing saying how to run them. Convert one with the app guide (Download it above), then Check GitHub." flush>
      <ul class="divide-y divide-border text-sm">
        <li v-for="r in imageOnly" :key="r.repo" class="px-4 py-2">
          <a :href="r.url" target="_blank" rel="noopener" class="font-mono text-xs hover:underline">{{ r.repo }}</a>
          <Badge v-if="r.private" class="ml-2">private</Badge>
        </li>
      </ul>
    </Card>

    <details v-if="others.length" class="rounded-lg border border-border bg-panel px-4 py-3 text-sm">
      <summary class="cursor-pointer text-fg-muted">{{ others.length }} other repos (not set up for App Deployer)</summary>
      <ul class="mt-2 columns-2 gap-6 font-mono text-xs text-fg-muted md:columns-3">
        <li v-for="r in others" :key="r.repo" class="truncate">
          <a :href="r.url" target="_blank" rel="noopener" class="hover:underline">{{ short(r.repo) }}</a><span v-if="r.fork"> (fork)</span>
        </li>
      </ul>
    </details>

    <AppComponentDialog v-if="dialog.app" v-model:open="dialog.open" :app="dialog.app" :component="dialog.component" />
  </div>
</template>
