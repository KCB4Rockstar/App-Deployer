<script setup lang="ts">
// One uploaded site: where it's served from, a new version, going back to the one before, how it's served, removing it.
import {computed, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {ExternalLink, RotateCcw, Trash2, Upload} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, dateTime} from '@/lib/format'
import {taskLabel, taskTone} from '@/lib/tasks'
import PageHeader from '@/components/PageHeader.vue'
import SiteDeployModal from '@/components/SiteDeployModal.vue'
import TaskModal from '@/components/TaskModal.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'

const props = defineProps<{code: string}>()
const route = useRoute()
const router = useRouter()
const qc = useQueryClient()
const q = useQuery({
  queryKey: computed(() => ['sites.get', props.code]),
  queryFn: () => trpc.sites.get.query({code: props.code}),
  refetchInterval: (query) => (query.state.data?.tasks.some((t) => t.status === 'running') ? 2_000 : 30_000),
})
const site = computed(() => q.data.value?.site ?? null)
const busy = computed(() => !!q.data.value?.tasks.some((t) => t.status === 'running'))
const tone = (s: string) => (s === 'live' ? 'ok' : s === 'failed' ? 'bad' : 'warn')

const taskId = ref<string | null>((route.query.task as string) ?? null)
const started = (r: {taskId: string}) => {
  taskId.value = r.taskId
  qc.invalidateQueries({queryKey: ['sites.get', props.code]})
}
function finished() {
  q.refetch()
  if (site.value === null) router.push('/sites')
}

const uploadOpen = ref(false)
const rollback = useMutation({mutationFn: () => trpc.sites.rollback.mutate({code: props.code}), onSuccess: started})
const remove = useMutation({
  mutationFn: () => trpc.sites.remove.mutate({code: props.code}),
  onSuccess: (r) => {
    taskId.value = r.taskId
  },
})
function askRemove() {
  if (confirm(`Remove ${site.value?.name}? Its address stops working and its files on the server are deleted. This can't be undone.`)) remove.mutate()
}
// When the removal finishes the site is gone: back to the list.
watch(
  () => q.error.value,
  (e) => {
    if (e && remove.isSuccess.value) router.push('/sites')
  },
)

// ---- how it's served
const entry = ref('')
const spa = ref(false)
watch(
  site,
  (s) => {
    if (s) {
      entry.value = s.entry
      spa.value = s.spa
    }
  },
  {immediate: true},
)
const changed = computed(() => !!site.value && (entry.value.trim() !== site.value.entry || spa.value !== site.value.spa))
const settings = useMutation({mutationFn: () => trpc.sites.settings.mutate({code: props.code, entry: entry.value.trim(), spa: spa.value}), onSuccess: started})
</script>

<template>
  <div>
    <p v-if="q.error.value && !remove.isSuccess.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <template v-if="site && q.data.value">
      <PageHeader :title="site.name" :description="`A static site on ${q.data.value.server.name}.`">
          <Button variant="secondary" :disabled="busy || !!q.data.value.serverProblem" @click="uploadOpen = true"><Upload class="size-4" /> Upload a new version</Button>
          <Button variant="danger" :disabled="busy" :loading="remove.isPending.value" @click="askRemove"><Trash2 class="size-4" /> Remove</Button>
      </PageHeader>
      <p v-if="q.data.value.serverProblem" class="mb-4 text-sm text-warn">{{ q.data.value.serverProblem }}</p>

      <div class="mb-6 grid gap-6 lg:grid-cols-2">
        <Card title="Served now">
          <dl class="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
            <dt class="text-fg-muted">Address</dt>
            <dd class="space-y-0.5">
              <a v-for="h in site.hostnames" :key="h" :href="`https://${h}`" target="_blank" rel="noopener" class="flex items-center gap-1 font-mono text-xs hover:underline">
                {{ h }}<ExternalLink class="size-3" />
              </a>
            </dd>
            <dt class="text-fg-muted">Status</dt>
            <dd><Badge :tone="tone(site.status)">{{ site.status }}</Badge></dd>
            <dt class="text-fg-muted">Release</dt>
            <dd class="font-mono text-xs">{{ site.release ?? 'none yet' }}<span v-if="site.deployedAt" class="ml-2 font-sans text-fg-muted" :title="dateTime(site.deployedAt)">{{ ago(site.deployedAt) }}</span></dd>
            <dt class="text-fg-muted">Server</dt>
            <dd><RouterLink :to="`/servers/${q.data.value.server.id}`" class="hover:underline">{{ q.data.value.server.name }}</RouterLink></dd>
          </dl>
          <div v-if="site.previousRelease" class="mt-4 flex items-center gap-3 border-t border-border pt-3 text-sm">
            <span class="flex-1 text-fg-muted">The release before, <span class="font-mono text-xs">{{ site.previousRelease }}</span>, is kept on the server.</span>
            <Button size="sm" variant="secondary" :disabled="busy" :loading="rollback.isPending.value" @click="rollback.mutate()">
              <RotateCcw class="size-3.5" /> Go back to {{ site.previousRelease }}
            </Button>
          </div>
          <p v-if="rollback.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(rollback.error.value) }}</p>
          <p v-if="remove.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(remove.error.value) }}</p>
        </Card>

        <Card title="How it's served" description="Applies to the release served now, straight away; a new version starts from these.">
          <div class="space-y-3">
            <Field label="Start file" hint="The page the address opens, at the top of the site's folder."><Input v-model="entry" mono /></Field>
            <label class="flex items-start gap-2 text-sm">
              <input v-model="spa" type="checkbox" class="mt-1" />
              <span>
                Single-page app
                <span class="block text-xs text-fg-muted">Any address that isn't a file gets the start file (for a built app's own routes). Off: /about finds about.html or about/index.html.</span>
              </span>
            </label>
            <p v-if="settings.error.value" class="text-sm text-bad">{{ errorMessage(settings.error.value) }}</p>
            <div class="flex justify-end">
              <Button size="sm" :disabled="!changed || busy || !site.release" :loading="settings.isPending.value" @click="settings.mutate()">Save</Button>
            </div>
          </div>
        </Card>
      </div>

      <Card title="History" flush>
        <ul class="divide-y divide-border text-sm">
          <li v-for="t in q.data.value.tasks" :key="t.id">
            <button class="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-muted/60" @click="taskId = t.id">
              <Badge :tone="taskTone(t.status)">{{ t.status }}</Badge>
              <span class="flex-1">{{ taskLabel({kind: 'site', args: t.args}) }}</span>
              <span class="text-xs text-fg-muted">{{ t.requestedBy }} · {{ ago(t.createdAt) }}</span>
            </button>
          </li>
          <li v-if="!q.data.value.tasks.length" class="px-4 py-3 text-fg-muted">Nothing yet.</li>
        </ul>
      </Card>

      <SiteDeployModal v-model:open="uploadOpen" :code="site.code" :current="{entry: site.entry, spa: site.spa}" @started="(id) => started({taskId: id})" />
    </template>
    <p v-else-if="!q.error.value" class="text-sm text-fg-muted">Loading…</p>
    <TaskModal v-model:task-id="taskId" @finished="finished" />
  </div>
</template>
