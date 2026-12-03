<script setup lang="ts">
import {ref} from 'vue'
import {useQuery, useQueryClient} from '@tanstack/vue-query'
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

const qc = useQueryClient()
const servers = useQuery({queryKey: ['servers.list'], queryFn: () => trpc.servers.list.query(), refetchInterval: 15_000})
const registering = ref(false)

function rootDisk(h: {disks: {mount: string; totalBytes: number; usedBytes: number}[]} | null) {
  return h?.disks.find((d) => d.mount === '/') ?? h?.disks[0] ?? null
}
</script>

<template>
  <PageHeader title="Servers" description="Each server runs vec-agent, which reports its health, pm2 processes and nginx sites.">
    <Button @click="registering = true"><Plus class="size-4" />Register server</Button>
  </PageHeader>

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

  <RegisterServer v-model:open="registering" @registered="qc.invalidateQueries({queryKey: ['servers.list']})" />
</template>
