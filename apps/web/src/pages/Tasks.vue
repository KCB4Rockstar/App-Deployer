<script setup lang="ts">
// Every task on every server, newest first: filter by status, kind, server or client, open one to follow its log
// live, and retry a failed one with what it was given.
import {computed, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useInfiniteQuery, useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {RotateCcw} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, dateTime, duration} from '@/lib/format'
import {taskClient, taskLabel, taskTone} from '@/lib/tasks'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import TaskModal from '@/components/TaskModal.vue'

const route = useRoute()
const router = useRouter()
const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const status = ref(q('status') as '' | 'running' | 'succeeded' | 'failed')
const kind = ref(q('kind'))
const server = ref(q('server'))
const client = ref(q('client'))
const clientTyped = ref(client.value)
let timer: ReturnType<typeof setTimeout> | undefined
watch(clientTyped, (v) => {
  clearTimeout(timer)
  timer = setTimeout(() => (client.value = v.trim().toLowerCase()), 300)
})
watch([status, kind, server, client], () =>
  router.replace({
    query: Object.fromEntries(
      Object.entries({status: status.value, kind: kind.value, server: server.value, client: client.value}).filter(([, v]) => v),
    ),
  }),
)

const servers = useQuery({queryKey: ['servers.list'], queryFn: () => trpc.servers.list.query()})
const facets = useQuery({queryKey: ['tasks.facets'], queryFn: () => trpc.tasks.facets.query()})
const list = useInfiniteQuery({
  queryKey: computed(() => ['tasks.list', status.value, kind.value, server.value, client.value]),
  queryFn: ({pageParam}) =>
    trpc.tasks.list.query({
      status: status.value || undefined,
      kind: kind.value || undefined,
      serverId: server.value || undefined,
      client: client.value || undefined,
      before: pageParam ?? undefined,
    }),
  initialPageParam: null as string | null,
  getNextPageParam: (last) => (last.hasMore ? new Date(last.items.at(-1)!.createdAt).toISOString() : null),
  refetchInterval: (qq) => (qq.state.data?.pages[0]?.items.some((t) => t.status === 'running') ? 3000 : 20_000),
})
const items = computed(() => list.data.value?.pages.flatMap((p) => p.items) ?? [])
const filtered = computed(() => !!(status.value || kind.value || server.value || client.value))
function reset() {
  status.value = ''
  kind.value = ''
  server.value = ''
  clientTyped.value = ''
  client.value = ''
}

const KIND_LABEL: Record<string, string> = {
  deploy: 'Deploy',
  componentAction: 'Restart / stop / start',
  backup: 'Backup',
  restore: 'Restore',
  setup: 'Server setup',
  agentUpdate: 'Agent update',
  provision: 'New client',
  removeDeployment: 'Remove client',
  migration: 'Migration',
  domain: 'Custom domain',
  move: 'Move to another server',
}

const qc = useQueryClient()
const open = ref<string | null>(null)
const retryError = ref<Record<string, string>>({})
const retry = useMutation({
  mutationFn: (taskId: string) => trpc.tasks.retry.mutate({taskId}),
  onSuccess: (r) => {
    open.value = r.taskId
    void qc.invalidateQueries({queryKey: ['tasks.list']})
  },
  onError: (e, taskId) => (retryError.value = {...retryError.value, [taskId]: errorMessage(e)}),
})
const took = (t: {createdAt: string | Date; finishedAt: string | Date | null}) =>
  t.finishedAt ? duration(Math.max(1, Math.round((new Date(t.finishedAt).getTime() - new Date(t.createdAt).getTime()) / 1000))) : null
const selectClass = 'h-8 rounded-md border border-border bg-panel px-2 text-xs'
</script>

<template>
  <PageHeader title="Tasks" description="Everything run on the servers: deploys, backups, restores, setup and agent updates. Open one to follow its log; a failed deploy, restart, backup, setup or agent update can be retried as it was." />

  <div class="mb-3 flex flex-wrap items-center gap-2">
    <select v-model="status" :class="selectClass" aria-label="Status">
      <option value="">Any status</option>
      <option value="running">Running</option>
      <option value="failed">Failed</option>
      <option value="succeeded">Succeeded</option>
    </select>
    <select v-model="kind" :class="selectClass" aria-label="Kind">
      <option value="">Any kind</option>
      <option v-for="k in facets.data.value?.kinds ?? []" :key="k" :value="k">{{ KIND_LABEL[k] ?? k }}</option>
    </select>
    <select v-model="server" :class="selectClass" aria-label="Server">
      <option value="">Any server</option>
      <optgroup label="Cloud servers">
        <option v-for="s in (servers.data.value ?? []).filter((x) => x.kind !== 'local')" :key="s.id" :value="s.id">{{ s.name }}</option>
      </optgroup>
      <optgroup v-if="(servers.data.value ?? []).some((x) => x.kind === 'local')" label="Local servers">
        <option v-for="s in (servers.data.value ?? []).filter((x) => x.kind === 'local')" :key="s.id" :value="s.id">{{ s.name }}</option>
      </optgroup>
    </select>
    <Input v-model="clientTyped" placeholder="Client codename" class="h-8 w-44 text-xs" />
    <Button v-if="filtered" size="sm" variant="ghost" @click="reset">Clear filters</Button>
  </div>

  <Card flush>
    <p v-if="list.error.value" class="px-4 py-6 text-sm text-bad">{{ errorMessage(list.error.value) }}</p>
    <p v-else-if="list.isLoading.value" class="px-4 py-6 text-sm text-fg-muted">Loading…</p>
    <p v-else-if="!items.length" class="px-4 py-6 text-sm text-fg-muted">{{ filtered ? 'No task matches these filters.' : 'No tasks yet.' }}</p>
    <table v-else class="w-full text-sm">
      <thead class="border-b border-border text-left text-xs text-fg-muted">
        <tr>
          <th class="px-4 py-2 font-medium">Started</th>
          <th class="px-3 py-2 font-medium">Task</th>
          <th class="px-3 py-2 font-medium">Client</th>
          <th class="px-3 py-2 font-medium">Server</th>
          <th class="px-3 py-2 font-medium">Status</th>
          <th class="px-3 py-2 font-medium">By</th>
          <th class="px-4 py-2" />
        </tr>
      </thead>
      <tbody>
        <tr v-for="t in items" :key="t.id" class="cursor-pointer border-b border-border align-top last:border-0 hover:bg-muted/60" @click="open = t.id">
          <td class="px-4 py-2 text-xs whitespace-nowrap text-fg-muted" :title="dateTime(t.createdAt)">{{ ago(t.createdAt) }}</td>
          <td class="px-3 py-2">
            <span class="font-medium">{{ taskLabel(t) }}</span>
            <p v-if="t.error" class="mt-0.5 line-clamp-2 text-xs text-bad">{{ t.error }}</p>
            <p v-if="retryError[t.id]" class="mt-0.5 text-xs text-bad">Retry: {{ retryError[t.id] }}</p>
          </td>
          <td class="px-3 py-2 text-xs">
            <RouterLink v-if="taskClient(t) && t.client" :to="`/clients/${t.client}`" class="hover:underline" @click.stop>{{ t.client }}</RouterLink>
            <span v-else class="text-fg-muted">{{ taskClient(t) ?? '—' }}</span>
          </td>
          <td class="px-3 py-2 text-xs">
            <RouterLink :to="`/servers/${t.serverId}`" class="hover:underline" @click.stop>{{ t.serverName }}</RouterLink>
          </td>
          <td class="px-3 py-2 whitespace-nowrap">
            <Badge :tone="taskTone(t.status)">{{ t.status }}</Badge>
            <span v-if="took(t)" class="ml-1.5 text-xs text-fg-muted">{{ took(t) }}</span>
          </td>
          <td class="max-w-40 truncate px-3 py-2 text-xs text-fg-muted">{{ t.requestedBy ?? '—' }}</td>
          <td class="px-4 py-1.5 text-right">
            <Button
              v-if="t.retryable"
              size="sm"
              variant="secondary"
              :loading="retry.isPending.value && retry.variables.value === t.id"
              @click.stop="retry.mutate(t.id)"
            >
              <RotateCcw class="size-3.5" />Retry
            </Button>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-if="list.hasNextPage.value" class="border-t border-border p-3 text-center">
      <Button size="sm" variant="secondary" :loading="list.isFetchingNextPage.value" @click="list.fetchNextPage()">Load older</Button>
    </div>
  </Card>

  <TaskModal v-model:task-id="open" @finished="qc.invalidateQueries({queryKey: ['tasks.list']})" />
</template>
