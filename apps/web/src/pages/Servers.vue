<script setup lang="ts">
import {computed, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Plus} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes, pct} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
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
function refreshAfterUpdate() {
  void qc.invalidateQueries({queryKey: ['servers.agents']})
  void qc.invalidateQueries({queryKey: ['servers.list']})
}

function rootDisk(h: {disks: {mount: string; totalBytes: number; usedBytes: number}[]} | null) {
  return h?.disks.find((d) => d.mount === '/') ?? h?.disks[0] ?? null
}
</script>

<template>
  <PageHeader title="Servers" description="Each server runs vec-agent, which reports its health, pm2 processes and nginx sites.">
    <Button @click="registering = true"><Plus class="size-4" />Register server</Button>
  </PageHeader>

  <Card v-if="agents.data.value && behind.length" flush class="mb-6">
    <div class="flex flex-wrap items-center gap-2 px-4 py-3">
      <span class="text-sm font-semibold">Agent {{ agents.data.value.latest }} is available</span>
      <span class="text-xs text-fg-muted">{{ behind.length }} of {{ agents.data.value.servers.length }} servers are on an older version. Nothing updates on its own.</span>
      <Button size="sm" variant="ghost" class="ml-auto" @click="showAgents = !showAgents">{{ showAgents ? 'Hide' : 'Show what it adds' }}</Button>
    </div>
    <ul v-if="showAgents" class="divide-y divide-border border-t border-border">
      <li v-for="s in behind" :key="s.id" class="px-4 py-3 text-sm">
        <div class="flex flex-wrap items-center gap-2">
          <RouterLink :to="`/servers/${s.id}`" class="font-medium hover:underline">{{ s.name }}</RouterLink>
          <span class="tabular text-xs text-fg-muted">{{ s.agentVersion ?? '?' }} → {{ agents.data.value.latest }}</span>
          <Badge v-if="s.safeNow" tone="ok">safe to update now</Badge>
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
    <p v-if="update.error.value" class="border-t border-border px-4 py-2 text-sm text-bad">{{ errorMessage(update.error.value) }}</p>
  </Card>

  <Card flush>
    <p v-if="servers.error.value" class="p-4 text-sm text-bad">{{ errorMessage(servers.error.value) }}</p>
    <Empty
      v-else-if="servers.data.value?.length === 0"
      title="No servers yet"
      body="Register each droplet, then run the install command on it. The agent only makes outbound connections."
    >
      <Button @click="registering = true"><Plus class="size-4" />Register server</Button>
    </Empty>
    <table v-else class="w-full text-sm">
      <thead class="border-b border-border text-left text-xs text-fg-muted">
        <tr>
          <th class="px-4 py-2 font-medium">Name</th>
          <th class="px-4 py-2 font-medium">Agent</th>
          <th class="px-4 py-2 font-medium">IP</th>
          <th class="px-4 py-2 font-medium">OS</th>
          <th class="px-4 py-2 text-right font-medium">Memory</th>
          <th class="px-4 py-2 text-right font-medium">Disk /</th>
          <th class="px-4 py-2 font-medium">pm2</th>
          <th class="px-4 py-2 font-medium">Last seen</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="s in servers.data.value"
          :key="s.id"
          class="cursor-pointer border-b border-border last:border-0 hover:bg-muted/60"
          @click="$router.push({name: 'server', params: {id: s.id}})"
        >
          <td class="px-4 py-2.5">
            <span class="font-medium">{{ s.name }}</span>
            <Badge v-if="s.setupPending" tone="warn" class="ml-2">needs setup</Badge>
            <Badge v-if="s.agentUpdateAvailable" class="ml-2">agent update</Badge>
          </td>
          <td class="px-4 py-2.5">
            <AgentStatus :status="s.agentStatus" />
            <span v-if="s.agentVersion" class="tabular ml-1.5 text-xs text-fg-muted">v{{ s.agentVersion }}</span>
          </td>
          <td class="px-4 py-2.5 font-mono text-xs">{{ s.publicIp ?? '—' }}</td>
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

  <TaskModal v-model:task-id="taskId" @finished="refreshAfterUpdate" />
  <RegisterServer v-model:open="registering" @registered="qc.invalidateQueries({queryKey: ['servers.list']})" />
</template>
