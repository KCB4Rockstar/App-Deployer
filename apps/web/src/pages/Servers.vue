<script setup lang="ts">
import {computed, reactive, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Plus} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes, pct} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import OsIcon from '@/components/OsIcon.vue'
import AgentStatus from '@/components/AgentStatus.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Empty from '@/components/ui/Empty.vue'
import Badge from '@/components/ui/Badge.vue'
import RegisterServer from '@/components/RegisterServer.vue'
import TaskModal from '@/components/TaskModal.vue'

const qc = useQueryClient()
const servers = useQuery({queryKey: ['servers.list'], queryFn: () => trpc.servers.list.query(), refetchInterval: 15_000})
const registering = ref(false)

const agents = useQuery({queryKey: ['servers.agents'], queryFn: () => trpc.servers.agents.query(), refetchInterval: 30_000})
const behind = computed(() => agents.data.value?.servers.filter((s) => s.behind) ?? [])
const showAgents = ref(false)
const taskId = ref<string | null>(null)
const update = useMutation({
  mutationFn: (id: string) => trpc.servers.updateAgent.mutate({id}),
  onSuccess: (r) => (taskId.value = r.taskId),
})
function confirmUpdate(s: {id: string; name: string; agentVersion: string | null}) {
  if (confirm(`Update the agent on ${s.name} from ${s.agentVersion ?? '?'} to ${agents.data.value?.latest}? Only vec-agent restarts; pm2 apps and containers keep running.`))
    update.mutate(s.id)
}

// Bulk: every server that's safe to update starts out ticked; untick any to leave them. Updates start one after
// another (each only restarts that server's vec-agent), and each row shows how its own went.
const selected = reactive(new Set<string>())
const seen = new Set<string>()
watch(behind, (list) => {
  for (const s of list) {
    if (seen.has(s.id)) continue
    seen.add(s.id)
    if (s.safeNow) selected.add(s.id)
  }
  for (const id of [...selected]) if (!list.some((s) => s.id === id && s.safeNow)) selected.delete(id)
})
const chosen = computed(() => behind.value.filter((s) => s.safeNow && selected.has(s.id)))
const safeCount = computed(() => behind.value.filter((s) => s.safeNow).length)
function toggle(id: string, on: boolean) {
  if (on) selected.add(id)
  else selected.delete(id)
}
function selectAll(on: boolean) {
  for (const s of behind.value) if (s.safeNow) toggle(s.id, on)
}
type BulkState = {state: 'waiting' | 'starting' | 'updating' | 'done' | 'failed'; taskId?: string; error?: string}
const bulk = reactive(new Map<string, BulkState>())
const bulkRunning = ref(false)
async function updateSelected() {
  const list = chosen.value
  if (!list.length || !agents.data.value) return
  const names = list.map((s) => s.name).join(', ')
  if (!confirm(`Update the agent to ${agents.data.value.latest} on ${list.length} server${list.length === 1 ? '' : 's'} (${names})? Only vec-agent restarts on each; pm2 apps and containers keep running.`)) return
  bulkRunning.value = true
  bulk.clear()
  for (const s of list) bulk.set(s.id, {state: 'waiting'})
  for (const s of list) {
    bulk.set(s.id, {state: 'starting'})
    try {
      const r = await trpc.servers.updateAgent.mutate({id: s.id})
      bulk.set(s.id, {state: 'updating', taskId: r.taskId})
      // One at a time, to the end: every server downloads the new agent through the dashboard's own connection, and
      // several downloads at once can choke it enough to drop every agent's connection.
      const t = await waitForTask(r.taskId)
      bulk.set(s.id, t.status === 'succeeded' ? {state: 'done', taskId: r.taskId} : {state: 'failed', taskId: r.taskId, error: t.error ?? 'Failed'})
    } catch (e) {
      bulk.set(s.id, {state: 'failed', error: errorMessage(e)})
    }
    refreshAfterUpdate()
  }
  bulkRunning.value = false
}
const bulkSummary = computed(() => {
  if (!bulk.size) return null
  const v = [...bulk.values()]
  const n = (st: BulkState['state']) => v.filter((b) => b.state === st).length
  const parts = [`${n('done')} of ${v.length} updated`]
  if (n('failed')) parts.push(`${n('failed')} failed`)
  if (bulkRunning.value) parts.push(`${n('waiting') + n('starting') + n('updating')} to go`)
  return parts.join(' · ')
})
async function waitForTask(id: string) {
  // A server on a slow link (a client's site) can take a quarter of an hour or more to download the agent.
  const until = Date.now() + 125 * 60_000
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000))
    const t = await trpc.servers.task.query({taskId: id})
    if (t.status !== 'running') return t
    if (Date.now() > until) return {status: 'failed' as const, error: 'Still running after 2 hours; check the server page.'}
  }
}

function refreshAfterUpdate() {
  void qc.invalidateQueries({queryKey: ['servers.agents']})
  void qc.invalidateQueries({queryKey: ['servers.list']})
}

// Cloud servers (droplets) and local servers (machines at client sites) are listed apart, here and on every page.
const GROUPS = [
  {kind: 'droplet', title: 'Cloud servers', description: 'Droplets the dashboard deploys clients to.', empty: 'No cloud servers yet.'},
  {kind: 'local', title: 'Local servers', description: "Machines at a client's site, reached through the tunnel.", empty: 'No local servers yet. Register one with "Local" chosen.'},
] as const
const groups = computed(() => GROUPS.map((g) => ({...g, rows: (servers.data.value ?? []).filter((s) => (s.kind ?? 'droplet') === g.kind)})))
const behindGroups = computed(() =>
  GROUPS.map((g) => ({title: g.title, rows: behind.value.filter((s) => (s.kind ?? 'droplet') === g.kind)})).filter((g) => g.rows.length),
)

function rootDisk(h: {disks: {mount: string; totalBytes: number; usedBytes: number}[]} | null) {
  return h?.disks.find((d) => d.mount === '/') ?? h?.disks[0] ?? null
}
</script>

<template>
  <PageHeader title="Servers" description="Cloud servers (droplets) and local servers at client sites. Each runs vec-agent, which reports its health, apps and sites.">
    <Button @click="registering = true"><Plus class="size-4" />Register server</Button>
  </PageHeader>

  <Card v-if="agents.data.value && (behind.length || bulk.size)" flush class="mb-6">
    <div class="flex flex-wrap items-center gap-2 px-4 py-3">
      <template v-if="behind.length">
        <span class="text-sm font-semibold">Agent {{ agents.data.value.latest }} is available</span>
        <span class="text-xs text-fg-muted">{{ behind.length }} of {{ agents.data.value.servers.length }} servers are on an older version. Nothing updates on its own.</span>
      </template>
      <span v-else class="text-sm font-semibold">Every server is on agent {{ agents.data.value.latest }}</span>
      <div v-if="behind.length" class="ml-auto flex items-center gap-2">
        <Button size="sm" variant="ghost" @click="showAgents = !showAgents">{{ showAgents ? 'Hide' : 'Choose servers · what it adds' }}</Button>
        <Button
          size="sm"
          :disabled="!chosen.length || bulkRunning"
          :loading="bulkRunning"
          :title="safeCount ? '' : 'None of them is safe to update right now'"
          @click="updateSelected"
        >
          Update {{ chosen.length === safeCount && chosen.length > 1 ? 'all' : 'selected' }} ({{ chosen.length }})
        </Button>
      </div>
    </div>
    <p v-if="bulkSummary" class="border-t border-border px-4 py-1.5 text-xs text-fg-muted">
      {{ bulkSummary }}<template v-if="!bulkRunning && [...bulk.values()].some((b) => b.state === 'failed')">. Failed ones stay on the list; their task shows why.</template>
    </p>
    <div v-if="showAgents && safeCount > 1" class="flex gap-3 border-t border-border px-4 py-1.5 text-xs">
      <button type="button" class="text-fg-muted hover:text-fg" @click="selectAll(true)">Select all safe</button>
      <button type="button" class="text-fg-muted hover:text-fg" @click="selectAll(false)">Select none</button>
    </div>
    <template v-if="showAgents">
    <div v-for="g in behindGroups" :key="g.title">
    <p class="border-t border-border bg-muted/40 px-4 py-1.5 text-xs font-medium text-fg-muted">{{ g.title }}</p>
    <ul class="divide-y divide-border border-t border-border">
      <li v-for="s in g.rows" :key="s.id" class="px-4 py-3 text-sm">
        <div class="flex flex-wrap items-center gap-2">
          <input
            type="checkbox"
            :checked="s.safeNow && selected.has(s.id)"
            :disabled="!s.safeNow || bulkRunning"
            :title="s.safeNow ? 'Include in Update selected' : s.blockers.join(' ')"
            :aria-label="`Include ${s.name}`"
            @change="toggle(s.id, ($event.target as HTMLInputElement).checked)"
          />
          <OsIcon :os="s.os" :wsl="s.wsl" />
          <RouterLink :to="`/servers/${s.id}`" class="font-medium hover:underline">{{ s.name }}</RouterLink>
          <span class="tabular text-xs text-fg-muted">{{ s.agentVersion ?? '?' }} → {{ agents.data.value.latest }}</span>
          <Badge v-if="s.safeNow" tone="ok">safe to update now</Badge>
          <template v-if="bulk.get(s.id)">
            <span v-if="bulk.get(s.id)!.state === 'waiting'" class="text-xs text-fg-muted">waiting…</span>
            <span v-else-if="bulk.get(s.id)!.state === 'starting'" class="text-xs text-fg-muted">starting…</span>
            <button v-else-if="bulk.get(s.id)!.state === 'updating'" type="button" class="text-xs text-fg-muted hover:underline" @click="taskId = bulk.get(s.id)!.taskId!">
              updating… · view
            </button>
            <button v-else-if="bulk.get(s.id)!.state === 'done'" type="button" class="text-xs text-ok hover:underline" @click="taskId = bulk.get(s.id)!.taskId!">
              updated · view
            </button>
            <span v-else class="text-xs text-bad">
              {{ bulk.get(s.id)!.error }}
              <button v-if="bulk.get(s.id)!.taskId" type="button" class="ml-1 hover:underline" @click="taskId = bulk.get(s.id)!.taskId!">view</button>
            </span>
          </template>
          <Badge v-else tone="warn" :title="s.blockers.join(' ')">not now</Badge>
          <Button
            size="sm"
            variant="secondary"
            class="ml-auto"
            :disabled="!s.safeNow"
            :title="s.blockers.join(' ')"
            :loading="update.isPending.value && update.variables.value === s.id"
            @click="confirmUpdate(s)"
          >
            Update agent
          </Button>
        </div>
        <p v-for="b in s.blockers" :key="b" class="mt-1 text-xs text-warn">{{ b }}</p>
        <ul class="mt-1.5 space-y-0.5 text-xs text-fg-muted">
          <li v-for="c in s.gains" :key="c.version"><span class="tabular font-medium text-fg">{{ c.version }}</span> {{ c.adds }}</li>
        </ul>
      </li>
    </ul>
    </div>
    </template>
    <p v-if="update.error.value" class="border-t border-border px-4 py-2 text-sm text-bad">{{ errorMessage(update.error.value) }}</p>
  </Card>

  <p v-if="servers.error.value" class="text-sm text-bad">{{ errorMessage(servers.error.value) }}</p>
  <Card v-else-if="servers.data.value?.length === 0" flush>
    <Empty title="No servers yet" body="Register each droplet or local machine, then run the install command on it. The agent only makes outbound connections.">
      <Button @click="registering = true"><Plus class="size-4" />Register server</Button>
    </Empty>
  </Card>
  <template v-else-if="servers.data.value">
    <section v-for="g in groups" :key="g.kind" class="mb-8">
      <div class="mb-3 flex items-baseline gap-2">
        <h2 class="text-sm font-semibold">{{ g.title }}</h2>
        <span class="tabular text-xs text-fg-muted">{{ g.rows.length }}</span>
        <span class="text-xs text-fg-muted">· {{ g.description }}</span>
      </div>
      <p v-if="!g.rows.length" class="text-sm text-fg-muted">{{ g.empty }}</p>
      <Card v-else flush>
        <table class="w-full text-sm">
          <thead class="border-b border-border text-left text-xs text-fg-muted">
            <tr>
              <th class="px-4 py-2 font-medium">Name</th>
              <th class="px-4 py-2 font-medium">Agent</th>
              <th class="px-4 py-2 font-medium">{{ g.kind === 'local' ? 'Location' : 'IP' }}</th>
              <th class="px-4 py-2 font-medium">OS</th>
              <th class="px-4 py-2 text-right font-medium">Memory</th>
              <th class="px-4 py-2 text-right font-medium">Disk /</th>
              <th class="px-4 py-2 font-medium">pm2</th>
              <th class="px-4 py-2 font-medium">Last seen</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="s in g.rows"
              :key="s.id"
              class="cursor-pointer border-b border-border last:border-0 hover:bg-muted/60"
              @click="$router.push({name: 'server', params: {id: s.id}})"
            >
              <td class="px-4 py-2.5">
                <span class="inline-flex items-center gap-2 font-medium"><OsIcon :os="s.facts?.os" :wsl="s.facts?.wsl" />{{ s.name }}</span>
                <Badge v-if="s.setupPending" tone="warn" class="ml-2">needs setup</Badge>
                <Badge v-if="s.agentUpdateAvailable" class="ml-2">agent update</Badge>
              </td>
              <td class="px-4 py-2.5">
                <AgentStatus :status="s.agentStatus" />
                <span v-if="s.agentVersion" class="tabular ml-1.5 text-xs text-fg-muted">v{{ s.agentVersion }}</span>
              </td>
              <td class="px-4 py-2.5 font-mono text-xs">
                <span v-if="g.kind === 'local'" class="font-sans text-fg-muted">{{ s.location ?? '—' }}</span>
                <template v-else>{{ s.publicIp ?? '—' }}</template>
              </td>
              <td class="px-4 py-2.5 text-fg-muted">{{ s.facts?.os ?? '—' }}</td>
              <td class="tabular px-4 py-2.5 text-right">
                <template v-if="s.heartbeat && s.facts">
                  {{ pct(s.heartbeat.memUsedBytes, s.facts.memTotalBytes) }}%
                  <span class="text-fg-muted">of {{ bytes(s.facts.memTotalBytes) }}</span>
                </template>
                <span v-else class="text-fg-muted">—</span>
              </td>
              <td class="tabular px-4 py-2.5 text-right">
                <template v-if="rootDisk(s.heartbeat)">
                  <span :class="pct(rootDisk(s.heartbeat)!.usedBytes, rootDisk(s.heartbeat)!.totalBytes) > 85 && 'font-medium text-bad'">
                    {{ pct(rootDisk(s.heartbeat)!.usedBytes, rootDisk(s.heartbeat)!.totalBytes) }}%
                  </span>
                  <span class="text-fg-muted"> of {{ bytes(rootDisk(s.heartbeat)!.totalBytes) }}</span>
                </template>
                <span v-else class="text-fg-muted">—</span>
              </td>
              <td class="px-4 py-2.5">
                <template v-if="s.pm2Count !== null">
                  <span class="tabular">{{ s.pm2Count }}</span>
                  <Badge v-if="s.pm2Unhealthy" tone="bad" class="ml-1.5">{{ s.pm2Unhealthy }} down</Badge>
                </template>
                <span v-else class="text-fg-muted">—</span>
              </td>
              <td class="px-4 py-2.5 text-fg-muted">{{ ago(s.lastSeenAt) }}</td>
            </tr>
          </tbody>
        </table>
      </Card>
    </section>
  </template>

  <TaskModal v-model:task-id="taskId" @finished="refreshAfterUpdate" />
  <RegisterServer v-model:open="registering" @registered="qc.invalidateQueries({queryKey: ['servers.list']})" />
</template>
