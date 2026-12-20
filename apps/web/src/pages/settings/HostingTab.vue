<script setup lang="ts">
// Where this dashboard is reached, and getting the agents ready before it moves to a new address (a droplet with
// its own domain), so no one has to log in to every server afterwards.
import {ref} from 'vue'
import {RouterLink} from 'vue-router'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import TunnelSettings from '@/components/TunnelSettings.vue'

const q = useQuery({queryKey: ['servers.hosting'], queryFn: () => trpc.servers.hosting.query(), refetchInterval: 30_000})

// Moving the dashboard: a deployment of its own image gets this one's keys, then its data, then the agents.
const qc = useQueryClient()
const move = useQuery({queryKey: ['handover.targets'], queryFn: () => trpc.handover.targets.query(), refetchInterval: 15_000})
const keys = useMutation({
  mutationFn: (deploymentId: string) => trpc.handover.giveKeys.mutate({deploymentId}),
  onSuccess: () => qc.invalidateQueries({queryKey: ['handover.targets']}),
})
const copy = useMutation({mutationFn: (deploymentId: string) => trpc.handover.copy.mutate({deploymentId})})
function confirmKeys(t: {deploymentId: string; origin: string}) {
  if (confirm(`Give ${t.origin} this dashboard's MASTER_KEY and BETTER_AUTH_SECRET (stored encrypted in its settings) and deploy it again with them?`))
    keys.mutate(t.deploymentId)
}
function confirmCopy(t: {deploymentId: string; origin: string}) {
  if (
    confirm(
      `Copy all of this dashboard's data to ${t.origin}, then have every agent connect to it instead of here?\n\nAfterwards, stop this dashboard and use the new one. Anything done here after the copy isn't carried over.`,
    )
  )
    copy.mutate(t.deploymentId)
}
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
      title="Move this dashboard"
      description="To run the dashboard somewhere else: deploy the App Deployer app (Settings → Apps) on a server like any other app, then hand over to it here. It gets this dashboard's keys, then all of its data, and the agents connect to it from then on."
    >
      <template v-if="move.data.value">
        <p v-if="!move.data.value.targets.length" class="text-sm text-fg-muted">
          No deployment of the dashboard yet. Tick App Deployer in Settings → Apps, then deploy it from Apps.
        </p>
        <ul class="space-y-4">
          <li v-for="t in move.data.value.targets" :key="t.deploymentId" class="space-y-2 text-sm">
            <div class="flex flex-wrap items-center gap-2">
              <RouterLink :to="`/deployments/${t.codename}`" class="font-medium hover:underline">{{ t.name }}</RouterLink>
              <span class="font-mono text-xs">{{ t.origin }}</span>
              <span class="text-xs text-fg-muted">on {{ t.server }}{{ t.version ? ` · ${t.version}` : '' }}</span>
              <Badge v-if="t.self" tone="ok" class="ml-auto">this dashboard</Badge>
            </div>
            <template v-if="!t.self">
              <p v-if="t.remoteError" class="text-xs text-warn">{{ t.remoteError }}</p>
              <ul v-else class="space-y-1 text-xs">
                <li class="flex gap-2">
                  <Badge :tone="t.keysMatch ? 'ok' : 'warn'">{{ t.keysMatch ? 'same keys' : 'other keys' }}</Badge>
                  <span class="text-fg-muted">{{ t.keysMatch ? 'It can read this dashboard’s secrets.' : 'Give it this dashboard’s keys first (step 1).' }}</span>
                </li>
                <li class="flex gap-2">
                  <Badge :tone="t.sameSchema ? 'ok' : 'warn'">{{ t.sameSchema ? 'same schema' : 'other schema' }}</Badge>
                  <span class="text-fg-muted">{{ t.remote?.migrations }} migrations there, {{ move.data.value.own.migrations }} here.</span>
                </li>
                <li class="flex gap-2">
                  <Badge :tone="t.remote?.fresh ? 'ok' : 'neutral'">{{ t.remote?.fresh ? 'empty' : 'has data' }}</Badge>
                  <span class="text-fg-muted">{{ t.remote?.fresh ? 'Ready to take the data.' : 'It takes a handover only while empty.' }}</span>
                </li>
                <li v-if="t.localAgentUrl" class="text-fg-muted">
                  The agent on {{ t.server }} will connect to <span class="font-mono">{{ t.localAgentUrl }}</span>, then <span class="font-mono">{{ t.agentUrl }}</span>.
                </li>
              </ul>
              <div class="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" :loading="keys.isPending.value" :disabled="!t.version" @click="confirmKeys(t)">1. Give it the keys</Button>
                <Button
                  size="sm"
                  :loading="copy.isPending.value"
                  :disabled="!t.keysMatch || !t.sameSchema || !t.remote?.fresh"
                  @click="confirmCopy(t)"
                >
                  2. Copy the data and move the agents
                </Button>
              </div>
            </template>
          </li>
        </ul>
        <p v-if="keys.data.value" class="mt-3 text-sm">Deploying it again with the keys: follow it in Tasks. Step 2 becomes available once it reports the same keys.</p>
        <p v-if="keys.error.value" class="mt-3 text-sm text-bad">{{ errorMessage(keys.error.value) }}</p>
        <p v-if="copy.error.value" class="mt-3 text-sm text-bad">{{ errorMessage(copy.error.value) }}</p>
        <div v-if="copy.data.value" class="mt-3 space-y-2 text-sm">
          <p>
            Copied {{ copy.data.value.rows }} rows in {{ copy.data.value.tables }} tables. The new dashboard restarts on them:
            <a :href="copy.data.value.origin" class="font-mono underline" target="_blank" rel="noopener">{{ copy.data.value.origin }}</a>.
          </p>
          <ul class="space-y-1">
            <li v-for="a in copy.data.value.agents" :key="a.name" class="flex flex-wrap gap-2">
              <Badge :tone="a.ok ? 'ok' : 'bad'">{{ a.ok ? 'moves over' : 'not moved' }}</Badge>
              <span>{{ a.name }}</span>
              <span class="text-xs text-fg-muted">{{ a.error ?? a.urls.join(', then ') }}</span>
            </li>
          </ul>
          <p class="text-fg-muted">Now stop this dashboard. The agents reconnect to the new one within a minute.</p>
        </div>
      </template>
    </Card>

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
