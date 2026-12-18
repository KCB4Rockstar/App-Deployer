<script setup lang="ts">
// A local server's Cloudflare Tunnel: the app hostnames it publishes (each to the machine's local Caddy), what
// Cloudflare says about the tunnel, and cloudflared on the machine. Deploying an app publishes its names; Apply sends
// the whole list again (and creates the tunnel the first time).
import {computed, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {RotateCw} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Button from '@/components/ui/Button.vue'
import Badge from '@/components/ui/Badge.vue'
import TaskModal from '@/components/TaskModal.vue'

const props = defineProps<{serverId: string; online: boolean}>()
const qc = useQueryClient()
const q = useQuery({
  queryKey: computed(() => ['tunnels.cloudflare', props.serverId]),
  queryFn: () => trpc.tunnels.cloudflare.query({serverId: props.serverId}),
  refetchInterval: 15_000,
})
const d = computed(() => q.data.value)

const taskId = ref<string | null>(null)
const apply = useMutation({
  mutationFn: () => trpc.tunnels.applyCloudflare.mutate({serverId: props.serverId}),
  onSuccess: (r) => (taskId.value = r.taskId),
})
function refresh() {
  void qc.invalidateQueries({queryKey: ['tunnels.cloudflare', props.serverId]})
  void qc.invalidateQueries({queryKey: ['servers.get', props.serverId]})
}

const edgeTone = computed(() => {
  const s = d.value?.edge?.status
  return s === 'healthy' ? 'ok' : s === 'degraded' ? 'warn' : s === 'down' ? 'bad' : 'neutral'
})
const agentTone = computed(() => {
  const c = d.value?.cloudflared
  return !c ? 'neutral' : c.active && c.connections > 0 ? 'ok' : 'bad'
})
</script>

<template>
  <Card title="Cloudflare Tunnel" description="App hostnames on this machine, published through Cloudflare to its local Caddy. Nothing is opened on the router.">
    <template #actions>
      <Button
        size="sm"
        variant="secondary"
        :disabled="!online || !d?.enabled || !d?.agentOk"
        :loading="apply.isPending.value"
        title="Publish this machine's app hostnames again (creates the tunnel the first time)"
        @click="apply.mutate()"
      >
        <RotateCw class="size-4" />Apply
      </Button>
    </template>

    <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <p v-else-if="!d" class="text-sm text-fg-muted">Loading…</p>
    <div v-else class="space-y-3 text-sm">
      <p v-if="!d.enabled" class="rounded-md bg-warn/10 px-3 py-2">
        Local servers publish through Cloudflare Tunnel once the base zone is on a Cloudflare account. Add it in
        <RouterLink :to="{name: 'settings', params: {tab: 'providers'}}" class="underline">Settings → Providers</RouterLink>.
      </p>
      <p v-if="d.enabled && !d.agentOk" class="rounded-md bg-warn/10 px-3 py-2">
        This machine's agent can't run Cloudflare Tunnel yet. Update it to {{ d.agentSince }} or later above.
      </p>

      <template v-if="d.tunnel">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-medium">{{ d.tunnel.name }}</span>
          <Badge :tone="edgeTone" title="What Cloudflare reports for the tunnel">{{ d.edge?.status ?? 'unknown' }}</Badge>
          <Badge :tone="agentTone" :title="d.cloudflared?.error ?? undefined">
            cloudflared {{ d.cloudflared ? (d.cloudflared.active ? `${d.cloudflared.connections} connection(s)` : 'stopped') : 'not installed' }}
          </Badge>
          <span v-if="d.cloudflared?.version" class="text-xs text-fg-muted">{{ d.cloudflared.version }}</span>
        </div>
        <p v-if="d.edgeError" class="text-xs text-bad">{{ d.edgeError }}</p>
        <p v-if="d.cloudflared?.error" class="text-xs text-bad">{{ d.cloudflared.error }}</p>
        <ul v-if="d.tunnel.hostnames.length" class="space-y-0.5">
          <li v-for="h in d.tunnel.hostnames" :key="h">
            <a :href="`https://${h}`" target="_blank" rel="noopener" class="font-mono text-xs hover:underline">{{ h }}</a>
            <span class="ml-1 text-xs text-fg-muted">→ local Caddy</span>
          </li>
        </ul>
        <p v-else class="text-fg-muted">No app hostnames on this machine yet.</p>
      </template>
      <p v-else-if="d.enabled" class="text-fg-muted">
        No tunnel yet. Deploying an app here creates it, with hostnames under {{ d.zone }}.
      </p>
      <p v-if="apply.error.value" class="text-bad">{{ errorMessage(apply.error.value) }}</p>
    </div>
  </Card>
  <TaskModal v-model:task-id="taskId" @finished="refresh" />
</template>
