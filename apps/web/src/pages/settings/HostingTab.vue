<script setup lang="ts">
// Where this dashboard is reached, and getting the agents ready before it moves to a new address (a droplet with
// its own domain), so no one has to log in to every server afterwards.
import {ref} from 'vue'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import TunnelSettings from '@/components/TunnelSettings.vue'

const q = useQuery({queryKey: ['servers.hosting'], queryFn: () => trpc.servers.hosting.query(), refetchInterval: 30_000})
const url = ref('')
const point = useMutation({mutationFn: () => trpc.servers.pointAgentsTo.mutate({url: url.value.trim()})})
function confirmPoint() {
  if (confirm(`Tell every agent to try ${url.value.trim()} first from its next reconnect, and this dashboard's address after it?`)) point.mutate()
}
</script>

<template>
  <div class="space-y-6">
    <Card title="This dashboard" description="Set in the API's .env. Passkeys only work on the web address they were added on.">
      <dl v-if="q.data.value" class="grid grid-cols-[10rem_1fr] gap-y-2 text-sm">
        <dt class="text-fg-muted">Web address</dt>
        <dd class="font-mono text-xs">{{ q.data.value.webOrigin }}</dd>
        <dt class="text-fg-muted">Agents connect to</dt>
        <dd class="font-mono text-xs">{{ q.data.value.agentUrl }}</dd>
      </dl>
    </Card>

    <TunnelSettings />

    <Card
      title="Moving the dashboard to a new address"
      description="Do this while this dashboard still runs. Each agent keeps its current connection and, from its next reconnect, tries the new address first and this one after it. Once this dashboard stops, the agents find the new one on their own."
    >
      <template v-if="q.data.value">
        <ul class="mb-4 space-y-1 text-sm">
          <li v-for="s in q.data.value.servers" :key="s.id" class="flex flex-wrap items-center gap-2">
            <span class="font-medium">{{ s.name }}</span>
            <Badge v-if="s.kind === 'local'">local</Badge>
            <span class="tabular text-xs text-fg-muted">agent {{ s.agentVersion ?? '?' }}</span>
            <Badge v-if="!s.canFollow" tone="warn" class="ml-auto">needs agent {{ q.data.value.since }}</Badge>
            <Badge v-else-if="!s.connected" tone="warn" class="ml-auto">not connected</Badge>
            <Badge v-else tone="ok" class="ml-auto">ready</Badge>
          </li>
        </ul>
        <p class="mb-3 text-xs text-fg-muted">
          A server whose agent is older than {{ q.data.value.since }} keeps only this address: update it first, or run the install command from the new
          dashboard on it afterwards.
        </p>
        <form class="flex max-w-xl flex-wrap items-end gap-2" @submit.prevent="confirmPoint">
          <Field label="New agent address" class="min-w-0 flex-1"><Input v-model="url" mono placeholder="wss://deploy-agents.example.com/agent/ws" /></Field>
          <Button type="submit" :loading="point.isPending.value" :disabled="!url.trim()">Point agents at it</Button>
        </form>
        <p v-if="point.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(point.error.value) }}</p>
        <ul v-if="point.data.value" class="mt-3 space-y-1 text-sm">
          <li v-for="r in point.data.value" :key="r.name" class="flex gap-2">
            <Badge :tone="r.ok ? 'ok' : 'bad'">{{ r.ok ? 'done' : 'not done' }}</Badge>
            <span>{{ r.name }}</span>
            <span v-if="r.error" class="text-xs text-fg-muted">{{ r.error }}</span>
          </li>
        </ul>
      </template>
    </Card>
  </div>
</template>
