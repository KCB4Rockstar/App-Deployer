<script setup lang="ts">
// One client's deployment: health, components with deploy/restart/stop, tasks, settings, and removal.
import {computed, reactive, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {ExternalLink, Eye, EyeOff, Play, RotateCw, Square, Trash2, Rocket} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, duration} from '@/lib/format'
import {taskLabel, taskTone} from '@/lib/tasks'
import {useComponentVersions} from '@/lib/versions'
import PageHeader from '@/components/PageHeader.vue'
import TaskModal from '@/components/TaskModal.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'

const props = defineProps<{codename: string}>()
const route = useRoute()
const router = useRouter()
const qc = useQueryClient()

const busy = ref(false) // a task is running; set from `tasks` below
const d = useQuery({
  queryKey: computed(() => ['deployments.get', props.codename]),
  queryFn: () => trpc.deployments.get.query({codename: props.codename}),
  refetchInterval: (): number => (busy.value ? 3000 : 30_000),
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
}

// ---- tasks
const openTaskId = ref<string | null>(typeof route.query.task === 'string' ? route.query.task : null)
watch(openTaskId, (v) => {
  if (!v && route.query.task) router.replace({query: {}})
})
function started(r: {taskId: string}) {
  openTaskId.value = r.taskId
  reload()
}
const removing = ref(false)
function taskFinished() {
  reload()
  if (removing.value) {
    removing.value = false
    router.push({name: 'clients'})
  }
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
const actionError = computed(() => deploy.error.value ?? action.error.value ?? reprovision.error.value ?? add.error.value)
const frontendHealth = (key: string) => health.data.value?.frontends.find((f) => f.key === key) ?? null
const live = (key: string) => d.data.value?.containers.find((c) => c.component === key && c.live) ?? null
const neverDeployed = computed(() => !!d.data.value && d.data.value.components.every((c) => !c.version))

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
  mutationFn: () => trpc.deployments.setSetting.mutate({id: d.data.value!.id, key: editing.value!.key.trim(), value: editing.value!.value, secret: editing.value!.secret}),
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

// ---- removal
const deleteOpen = ref(false)
const confirmText = ref('')
const remove = useMutation({
  mutationFn: () => trpc.deployments.remove.mutate({id: d.data.value!.id, confirm: confirmText.value}),
  onSuccess: (r) => {
    deleteOpen.value = false
    removing.value = true
    started(r)
  },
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
    </PageHeader>

    <div class="grid gap-6 lg:grid-cols-3">
      <div class="space-y-6 lg:col-span-2">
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
                <template v-if="c.kind === 'api' && live(c.key)">
                  <Button size="sm" variant="secondary" :disabled="!!running" @click="action.mutate({key: c.key, action: 'restart'})"><RotateCw class="size-3.5" />Restart</Button>
                  <Button v-if="live(c.key)!.state === 'running'" size="sm" variant="secondary" :disabled="!!running" @click="action.mutate({key: c.key, action: 'stop'})"><Square class="size-3.5" />Stop</Button>
                  <Button v-else size="sm" variant="secondary" :disabled="!!running" @click="action.mutate({key: c.key, action: 'start'})"><Play class="size-3.5" />Start</Button>
                </template>
              </div>
              <p v-else class="text-xs text-fg-muted">Deploying this component from the dashboard comes next.</p>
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

        <Card v-if="tasks.data.value?.length" title="History" flush>
          <ul class="divide-y divide-border">
            <li v-for="t in tasks.data.value" :key="t.id" class="flex cursor-pointer items-center gap-3 px-4 py-2.5 text-sm hover:bg-muted/60" @click="openTaskId = t.id">
              <Badge :tone="taskTone(t.status)">{{ t.status }}</Badge>
              <span class="font-medium">{{ taskLabel(t) }}</span>
              <span v-if="t.error" class="min-w-0 truncate text-xs text-bad" :title="t.error">{{ t.error }}</span>
              <span class="ml-auto shrink-0 text-xs text-fg-muted">{{ t.requestedBy }} · {{ ago(t.createdAt) }}</span>
            </li>
          </ul>
        </Card>

        <Card title="Environment" description="This deployment's own values and the shared ones it inherits. Changes apply at the next deploy." flush>
          <template #actions>
            <Button size="sm" variant="secondary" @click="editing = {key: '', value: '', secret: true}">Add or override</Button>
          </template>
          <table class="w-full text-sm">
            <tbody>
              <tr v-if="editing" class="border-b border-border bg-muted/40">
                <td class="px-4 py-2"><Input v-model="editing.key" placeholder="KEY_NAME" mono /></td>
                <td class="px-4 py-2"><Input v-model="editing.value" :type="editing.secret ? 'password' : 'text'" autocomplete="new-password" mono /></td>
                <td class="space-x-1 px-4 py-2 text-right whitespace-nowrap">
                  <label class="mr-2 text-xs"><input v-model="editing.secret" type="checkbox" class="mr-1" />secret</label>
                  <Button size="sm" :disabled="!editing.key" :loading="saveSetting.isPending.value" @click="saveSetting.mutate()">Save</Button>
                  <Button size="sm" variant="ghost" @click="editing = null">Cancel</Button>
                </td>
              </tr>
              <tr v-for="s in settings.data.value" :key="s.key" class="border-b border-border last:border-0">
                <td class="w-64 px-4 py-2 font-mono text-xs">
                  {{ s.key }}
                  <Badge v-if="s.source === 'shared'" class="ml-1">shared</Badge>
                  <Badge v-else-if="s.managed" class="ml-1">managed</Badge>
                </td>
                <td class="px-4 py-2 font-mono text-xs break-all">
                  <template v-if="!s.secret">{{ s.value }}</template>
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
                    {{ s.source === 'shared' ? 'Override' : 'Change' }}
                  </Button>
                  <Button v-if="s.source === 'deployment' && !s.managed" size="sm" variant="ghost" @click="removeSetting.mutate(s.key)">Remove</Button>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="saveSetting.error.value || reveal.error.value" class="px-4 pb-3 text-sm text-bad">{{ errorMessage(saveSetting.error.value ?? reveal.error.value) }}</p>
        </Card>
      </div>

      <div class="space-y-6">
        <Card title="Health">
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
            <dd class="col-span-2 font-mono text-xs">{{ d.data.value.databaseName }} <span class="font-sans text-fg-muted">on {{ d.data.value.clusterName }}</span></dd>
            <dt class="text-fg-muted">Running</dt>
            <dd class="col-span-2 space-y-0.5">
              <div v-for="c in d.data.value.containers" :key="c.container" class="font-mono text-xs">
                {{ c.state === 'files' ? `${c.component}/${c.container}` : c.container }} <span class="text-fg-muted">{{ c.state === 'files' ? 'files' : `${c.version} · ${c.state}` }}{{ c.live ? ' · live' : '' }}</span>
              </div>
              <span v-if="!d.data.value.containers.length" class="text-xs text-fg-muted">none</span>
            </dd>
          </dl>
        </Card>

        <Card title="Delete client">
          <p class="mb-3 text-sm text-fg-muted">Removes its containers, files, search index, DNS records, and its database and role. This can't be undone.</p>
          <Button variant="danger" :disabled="!!running" @click="(deleteOpen = true), (confirmText = '')"><Trash2 class="size-4" />Delete {{ d.data.value.client.codename }}</Button>
        </Card>
      </div>
    </div>

    <TaskModal v-model:task-id="openTaskId" @finished="taskFinished" />

    <Modal v-model:open="deleteOpen" :title="`Delete ${d.data.value.client.codename}?`">
      <ul class="mb-3 list-disc space-y-0.5 pl-5 text-sm text-fg-muted">
        <li>drops database and role <span class="font-mono">{{ d.data.value.databaseName }}</span> on {{ d.data.value.clusterName }}</li>
        <li>removes its containers and its folder on {{ d.data.value.server.name }}</li>
        <li>deletes its search index and DNS records</li>
      </ul>
      <p class="mb-2 text-sm">There's no backup step yet, so the data is gone for good. Type <span class="font-mono font-medium">{{ d.data.value.client.codename }}</span> to confirm.</p>
      <Input v-model="confirmText" mono autocomplete="off" />
      <div class="mt-3 flex gap-2">
        <Button variant="danger" :disabled="confirmText !== d.data.value.client.codename" :loading="remove.isPending.value" @click="remove.mutate()">Delete for good</Button>
        <Button variant="ghost" @click="deleteOpen = false">Cancel</Button>
      </div>
      <p v-if="remove.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(remove.error.value) }}</p>
    </Modal>
  </template>
</template>
