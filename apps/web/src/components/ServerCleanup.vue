<script setup lang="ts">
// Cleaning up a server after its clients moved into containers: the old pm2 apps (each folder packed into
// /opt/deployer/archive, checked, then deleted; Meilisearch and static file servers only leave pm2) and their nginx sites.
// pm2 and nginx are stopped once nothing is left for them, never uninstalled. Allowed only when nothing there is
// live, and always after a dry run of exactly what's picked. Docker images are never touched.
import {computed, reactive, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {AlertTriangle} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Input from '@/components/ui/Input.vue'
import TaskModal from '@/components/TaskModal.vue'

const props = defineProps<{serverId: string; online: boolean}>()
const qc = useQueryClient()

const shown = ref(false)
const plan = useQuery({
  queryKey: computed(() => ['cleanup.plan', props.serverId]),
  queryFn: () => trpc.cleanup.plan.query({serverId: props.serverId}),
  enabled: shown,
})
const p = computed(() => plan.data.value)
const blocked = computed(() => !!p.value?.blockers.length)

const appKey = (a: {name: string; windows: boolean}) => `${a.windows ? 'win:' : ''}${a.name}`
const pickedApps = reactive<Record<string, boolean>>({})
const pickedSites = reactive<Record<string, boolean>>({})
watch(
  p,
  (v) => {
    if (!v) return
    for (const a of v.apps) pickedApps[appKey(a)] ??= !(a.kind === 'app' && a.status === 'online')
    for (const s of v.sites) pickedSites[s.file] ??= s.suggested
  },
  {immediate: true},
)
const chosenApps = computed(() => (p.value?.apps ?? []).filter((a) => pickedApps[appKey(a)]).map((a) => ({name: a.name, windows: a.windows})))
const chosenSites = computed(() => (p.value?.sites ?? []).filter((s) => pickedSites[s.file] && !s.live).map((s) => s.file))
const selection = computed(() => JSON.stringify([chosenApps.value, chosenSites.value]))

const KIND: Record<string, string> = {app: 'client app', search: 'Meilisearch', serve: 'static file server'}
const fate = (a: {kind: string}) => (a.kind === 'app' ? 'leaves pm2; folder archived, then deleted' : 'leaves pm2; its files stay')

// The real run is offered only after a dry run of exactly this selection succeeded.
const taskId = ref<string | null>(null)
const dryRun = ref<{selection: string; taskId: string} | null>(null)
const dryTask = useQuery({
  queryKey: computed(() => ['servers.task', dryRun.value?.taskId]),
  queryFn: () => trpc.servers.task.query({taskId: dryRun.value!.taskId}),
  enabled: computed(() => !!dryRun.value),
  refetchInterval: (q) => (q.state.data?.status === 'running' ? 2000 : false),
})
const dryRunOk = computed(() => !!dryRun.value && dryRun.value.selection === selection.value && dryTask.data.value?.status === 'succeeded')
const confirmName = ref('')

const run = useMutation({
  mutationFn: (dry: boolean) =>
    trpc.cleanup.run.mutate({serverId: props.serverId, dryRun: dry, apps: chosenApps.value, sites: chosenSites.value, confirm: dry ? undefined : confirmName.value}),
  onSuccess: (r, dry) => {
    taskId.value = r.taskId
    if (dry) dryRun.value = {selection: selection.value, taskId: r.taskId}
    else {
      dryRun.value = null
      confirmName.value = ''
    }
  },
})
function finished() {
  qc.invalidateQueries({queryKey: ['cleanup.plan', props.serverId]})
  qc.invalidateQueries({queryKey: ['servers.get', props.serverId]})
}
</script>

<template>
  <Card title="Clean up after the move" description="Once every client here runs in containers: removes the old pm2 apps and their nginx sites.">
    <template #actions>
      <Button v-if="!shown" size="sm" variant="secondary" @click="shown = true">Check what would go</Button>
      <Button v-else size="sm" variant="ghost" :loading="plan.isFetching.value" @click="plan.refetch()">Check again</Button>
    </template>

    <p v-if="!shown" class="text-xs text-fg-muted">
      Each old app's folder is packed into /opt/deployer/archive (without node_modules) and checked before it's deleted. pm2 and nginx
      are stopped once nothing is left for them, not uninstalled. Docker images, databases, Postgres and the tunnel are never
      touched.
    </p>
    <p v-else-if="plan.error.value" class="text-sm text-bad">{{ errorMessage(plan.error.value) }}</p>
    <p v-else-if="!p" class="text-sm text-fg-muted">Checking…</p>
    <div v-else class="space-y-4">
      <div v-if="p.blockers.length" class="space-y-1 rounded-md border border-warn/40 bg-warn/8 p-3 text-sm">
        <p v-for="b in p.blockers" :key="b" class="flex items-start gap-2"><AlertTriangle class="mt-0.5 size-4 shrink-0 text-warn" />{{ b }}</p>
      </div>
      <p v-if="!p.apps.length && !p.sites.length" class="text-sm text-fg-muted">Nothing left to clean up: no pm2 apps and no nginx sites besides the default.</p>

      <div v-if="p.apps.length">
        <p class="mb-1.5 text-xs font-medium text-fg-muted">pm2 apps</p>
        <ul class="divide-y divide-border rounded-md border border-border">
          <li v-for="a in p.apps" :key="appKey(a)" class="flex items-start gap-3 px-3 py-2 text-sm">
            <input v-model="pickedApps[appKey(a)]" type="checkbox" class="mt-1" :disabled="a.kind === 'app' && a.status === 'online'" />
            <div class="min-w-0 flex-1">
              <p>
                <span class="font-medium">{{ a.name }}</span>
                <span class="ml-2 text-xs text-fg-muted">{{ KIND[a.kind] }}{{ a.client ? ` · ${a.client}` : '' }}{{ a.windows ? ' · pm2 for Windows' : '' }}</span>
              </p>
              <p class="truncate font-mono text-xs text-fg-muted" :title="a.cwd ?? ''">{{ a.cwd ?? 'no folder reported' }}</p>
              <p class="text-xs text-fg-muted">{{ fate(a) }}</p>
            </div>
            <Badge v-if="a.migrated" tone="ok">moved</Badge>
            <Badge :tone="a.status === 'online' ? (a.kind === 'app' ? 'bad' : 'warn') : 'neutral'">{{ a.status }}</Badge>
          </li>
        </ul>
      </div>

      <div v-if="p.sites.length">
        <p class="mb-1.5 text-xs font-medium text-fg-muted">nginx sites (moved to /etc/nginx/vec-disabled, not deleted)</p>
        <ul class="divide-y divide-border rounded-md border border-border">
          <li v-for="s in p.sites" :key="s.file" class="flex items-start gap-3 px-3 py-2 text-sm">
            <input v-model="pickedSites[s.file]" type="checkbox" class="mt-1" :disabled="s.live" />
            <div class="min-w-0 flex-1">
              <p class="font-mono text-xs">{{ s.file }}</p>
              <p class="text-xs text-fg-muted">
                {{ s.names.join(', ') || 'no names' }}{{ s.ports.length ? ` · port ${s.ports.join(', ')}` : '' }}{{ s.roots.length ? ` · files ${s.roots.join(', ')}` : '' }}
              </p>
              <p class="text-xs text-fg-muted">{{ s.reason ?? "Not matched to anything being removed: check what it is before ticking it." }}</p>
            </div>
            <Badge v-if="s.live" tone="bad">live</Badge>
          </li>
        </ul>
      </div>

      <div v-if="p.apps.length || p.sites.length" class="space-y-2">
        <div class="flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            :disabled="blocked || !online || (!chosenApps.length && !chosenSites.length)"
            :loading="run.isPending.value && run.variables.value === true"
            @click="run.mutate(true)"
          >
            Dry run
          </Button>
          <span class="text-xs text-fg-muted">Lists every step on the server, changes nothing. Needed before the cleanup itself.</span>
        </div>
        <div v-if="dryRunOk" class="rounded-md border border-border bg-muted/60 p-3 text-sm">
          <p class="mb-2">
            The dry run passed. Cleaning up can't be undone from the dashboard: switching back to pm2 stops being possible for
            these clients (their folders stay in /opt/deployer/archive). Type <span class="font-mono">{{ p.server.name }}</span> to confirm.
          </p>
          <div class="flex items-center gap-2">
            <Input v-model="confirmName" class="max-w-xs" autocomplete="off" />
            <Button
              size="sm"
              :disabled="confirmName !== p.server.name || blocked || !online"
              :loading="run.isPending.value && run.variables.value === false"
              @click="run.mutate(false)"
            >
              Clean up {{ p.server.name }}
            </Button>
          </div>
        </div>
        <p v-else-if="dryRun && dryRun.selection !== selection" class="text-xs text-fg-muted">The selection changed since the dry run; run it again.</p>
        <p v-else-if="dryTask.data.value?.status === 'failed'" class="text-xs text-bad">The dry run failed: see its output. Nothing was changed.</p>
      </div>
      <p v-if="run.error.value" class="text-sm text-bad">{{ errorMessage(run.error.value) }}</p>
    </div>
    <TaskModal v-model:task-id="taskId" @finished="finished" />
  </Card>
</template>
