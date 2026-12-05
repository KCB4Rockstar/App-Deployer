<script setup lang="ts">
// A local server's tunnel: the names it publishes (each a front end and an API), whether frps accepted them, the
// local ports they go to, and tunnels set up by hand before, which can be taken over.
import {computed, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Plus, RotateCw, Trash2} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Button from '@/components/ui/Button.vue'
import Badge from '@/components/ui/Badge.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import Modal from '@/components/ui/Modal.vue'
import TaskModal from '@/components/TaskModal.vue'

const props = defineProps<{serverId: string; online: boolean}>()
const qc = useQueryClient()
const q = useQuery({
  queryKey: computed(() => ['tunnels.list', props.serverId]),
  queryFn: () => trpc.tunnels.list.query({serverId: props.serverId}),
  refetchInterval: 10_000,
})
const d = computed(() => q.data.value)
const deployments = useQuery({queryKey: ['deployments.list'], queryFn: () => trpc.deployments.list.query(), staleTime: 60_000})
const codenames = computed(() => [...new Set((deployments.data.value ?? []).map((x) => x.codename))].sort())

const taskId = ref<string | null>(null)
const note = ref<string | null>(null)
function done(r: {taskId: string | null; applyError?: string | null}) {
  if (r.taskId) taskId.value = r.taskId
  note.value = r.applyError ?? null
  void qc.invalidateQueries({queryKey: ['tunnels.list', props.serverId]})
}
function refresh() {
  void qc.invalidateQueries({queryKey: ['tunnels.list', props.serverId]})
  void qc.invalidateQueries({queryKey: ['servers.get', props.serverId]})
}

// ---- add
const adding = ref(false)
const form = ref({name: '', client: '', frontendPort: '', backendPort: ''})
function openAdd() {
  form.value = {name: '', client: '', frontendPort: String(d.value?.next.frontendPort ?? 1000), backendPort: String(d.value?.next.backendPort ?? 3015)}
  add.reset()
  adding.value = true
}
const NAME = /^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$/
const nameOk = computed(() => NAME.test(form.value.name.trim()))
const nameHint = computed(() => {
  const n = form.value.name.trim() || 'name'
  return `Lowercase letters, digits and dashes. Front end https://${n}.${d.value?.domain}, API https://${n}api.${d.value?.domain}`
})
const add = useMutation({
  mutationFn: () =>
    trpc.tunnels.add.mutate({
      serverId: props.serverId,
      name: form.value.name.trim(),
      client: form.value.client.trim() || undefined,
      frontendPort: Number(form.value.frontendPort) || undefined,
      backendPort: Number(form.value.backendPort) || undefined,
    }),
  onSuccess: (r) => {
    adding.value = false
    done(r)
  },
})

// ---- remove, apply, take over
const remove = useMutation({mutationFn: (id: string) => trpc.tunnels.remove.mutate({id}), onSuccess: done})
function confirmRemove(t: {id: string; name: string; hosts: {front: string; api: string}}) {
  if (confirm(`Stop publishing ${t.name}? https://${t.hosts.front} and https://${t.hosts.api} stop working until it's added again. The apps on this machine keep running.`))
    remove.mutate(t.id)
}
const apply = useMutation({mutationFn: () => trpc.tunnels.republish.mutate({serverId: props.serverId}), onSuccess: (r) => done({taskId: r.taskId})})
const adopt = useMutation({
  mutationFn: (unit: string) => trpc.tunnels.adopt.mutate({serverId: props.serverId, unit}),
  onSuccess: (r) => done({taskId: r.taskId}),
})
function confirmAdopt(l: {unit: string; name: string; frontendPort: number | null; backendPort: number | null; windows?: boolean}) {
  if (
    confirm(
      `Take over ${l.name}? The agent stops ${l.windows ? `the Windows scheduled task ${l.unit} (disabled, not deleted)` : l.unit} and publishes the same names itself (front end :${l.frontendPort ?? 1000}, API :${l.backendPort ?? 3015}). The site is unreachable for a few seconds while it switches.`,
    )
  )
    adopt.mutate(l.unit)
}

const removeOld = useMutation({
  mutationFn: (unit: string) => trpc.tunnels.removeOld.mutate({serverId: props.serverId, unit}),
  onSuccess: (r) => done({taskId: r.taskId}),
})
function confirmRemoveOld(l: {unit: string; name: string; windows?: boolean}) {
  if (
    confirm(
      `Remove the old install of ${l.name}? This deletes ${l.windows ? `the Windows scheduled task ${l.unit}` : `the ${l.unit} service`} and what the old installer made in its folder: its configs (which hold the tunnel token), logs, frpc and token file. The installer's scripts are kept. The agent's tunnel keeps serving ${l.name}; this can't be undone, but the name can always be published again from here.`,
    )
  )
    removeOld.mutate(l.unit)
}

const busy = computed(() => add.isPending.value || remove.isPending.value || apply.isPending.value || adopt.isPending.value || removeOld.isPending.value)
const actionError = computed(() => remove.error.value ?? apply.error.value ?? adopt.error.value ?? removeOld.error.value)
const notTakenOver = computed(() => d.value?.legacy.filter((l) => !l.known || l.active) ?? [])
/** Taken over: the old service is stopped, but its install is still on the machine. */
const leftBehind = computed(() => d.value?.legacy.filter((l) => l.known && !l.active) ?? [])

type Proxy = {status: string; error: string} | null
function tone(p: Proxy): 'ok' | 'warn' | 'bad' | 'neutral' {
  if (!p) return 'neutral'
  if (p.status === 'running') return 'ok'
  return p.error ? 'bad' : 'warn'
}
const label = (p: Proxy) => (!p ? 'not published' : p.status === 'running' ? 'live' : p.status)
</script>

<template>
  <Card title="Tunnel" description="What this machine publishes through the tunnel server. Each name is a front end and its API.">
    <template #actions>
      <Button size="sm" variant="secondary" :disabled="!online || !d?.tunnels.length || busy" :loading="apply.isPending.value" title="Send the list to the agent again" @click="apply.mutate()">
        <RotateCw class="size-4" />Apply
      </Button>
      <Button size="sm" :disabled="!d" @click="openAdd"><Plus class="size-4" />Add name</Button>
    </template>

    <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <p v-else-if="!d" class="text-sm text-fg-muted">Loading…</p>
    <div v-else class="space-y-4">
      <p v-if="!d.tokenSet" class="rounded-md bg-warn/10 px-3 py-2 text-sm">
        The tunnel token isn't set yet. Add it in <RouterLink :to="{name: 'settings', params: {tab: 'hosting'}}" class="underline">Settings → Hosting</RouterLink>.
      </p>
      <p v-if="!d.agentReady" class="rounded-md bg-warn/10 px-3 py-2 text-sm">
        This machine's agent ({{ d.agentVersion ?? 'unknown version' }}) can't run the tunnel yet. Update it to 0.10.0 or later above.
      </p>
      <p v-if="d.frpc?.error && d.tunnels.length" class="text-sm text-bad">{{ d.frpc.error }}</p>

      <table v-if="d.tunnels.length" class="w-full text-sm">
        <thead class="border-b border-border text-left text-xs text-fg-muted">
          <tr>
            <th class="py-2 pr-3 font-medium">Name</th>
            <th class="py-2 pr-3 font-medium">Front end</th>
            <th class="py-2 pr-3 font-medium">API</th>
            <th class="py-2 pr-3 font-medium">Client</th>
            <th class="py-2" />
          </tr>
        </thead>
        <tbody>
          <tr v-for="t in d.tunnels" :key="t.id" class="border-b border-border last:border-0">
            <td class="py-2 pr-3 font-medium">{{ t.name }}</td>
            <td class="py-2 pr-3">
              <a :href="`https://${t.hosts.front}`" target="_blank" rel="noopener" class="font-mono text-xs hover:underline">{{ t.hosts.front }}</a>
              <span class="tabular ml-1 text-xs text-fg-muted">→ :{{ t.frontendPort }}</span>
              <Badge :tone="tone(t.web)" class="ml-2" :title="t.web?.error || undefined">{{ label(t.web) }}</Badge>
            </td>
            <td class="py-2 pr-3">
              <span class="font-mono text-xs">{{ t.hosts.api }}</span>
              <span class="tabular ml-1 text-xs text-fg-muted">→ :{{ t.backendPort }}</span>
              <Badge :tone="tone(t.api)" class="ml-2" :title="t.api?.error || undefined">{{ label(t.api) }}</Badge>
            </td>
            <td class="py-2 pr-3">
              <RouterLink v-if="t.client" :to="`/clients/${t.client}`" class="hover:underline">{{ t.client }}</RouterLink>
              <span v-else class="text-fg-muted">—</span>
            </td>
            <td class="py-2 text-right">
              <Button size="icon" variant="ghost" aria-label="Remove" title="Stop publishing this name" :disabled="busy" @click="confirmRemove(t)"><Trash2 class="size-4" /></Button>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="!notTakenOver.length" class="text-sm text-fg-muted">
        Nothing is published from this machine yet. Add the client's name: it becomes https://&lt;name&gt;.{{ d.domain }} for the front end and
        https://&lt;name&gt;api.{{ d.domain }} for the API.
      </p>
      <p v-for="t in d.tunnels.filter((x) => x.web?.error || x.api?.error)" :key="`e-${t.id}`" class="text-xs text-bad">
        {{ t.name }}: {{ t.web?.error || t.api?.error }}
      </p>

      <div v-if="notTakenOver.length" class="rounded-md border border-border">
        <p class="border-b border-border px-3 py-2 text-xs font-medium">Set up by hand before</p>
        <ul class="divide-y divide-border">
          <li v-for="l in notTakenOver" :key="l.unit" class="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
            <span class="font-medium">{{ l.name }}</span>
            <span class="font-mono text-xs text-fg-muted">{{ l.unit }}</span>
            <Badge v-if="l.windows">Windows task</Badge>
            <span class="tabular text-xs text-fg-muted">:{{ l.frontendPort ?? '?' }} / :{{ l.backendPort ?? '?' }}</span>
            <Badge :tone="l.active ? 'ok' : 'neutral'">{{ l.active ? 'running' : 'stopped' }}</Badge>
            <Button size="sm" variant="secondary" class="ml-auto" :disabled="!online || !d.agentReady || !d.tokenSet || busy" :loading="adopt.isPending.value && adopt.variables.value === l.unit" @click="confirmAdopt(l)">
              Take over
            </Button>
          </li>
        </ul>
        <p class="border-t border-border px-3 py-2 text-xs text-fg-muted">
          Taking over moves the name to the agent's own tunnel, so it shows and is managed here. The old service is stopped and disabled, not deleted.
        </p>
      </div>

      <div v-if="leftBehind.length" class="rounded-md border border-border">
        <p class="border-b border-border px-3 py-2 text-xs font-medium">Taken over, old install still here</p>
        <ul class="divide-y divide-border">
          <li v-for="l in leftBehind" :key="l.unit" class="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
            <span class="font-medium">{{ l.name }}</span>
            <span class="font-mono text-xs text-fg-muted">{{ l.unit }}</span>
            <Badge v-if="l.windows">Windows task</Badge>
            <Badge>disabled</Badge>
            <Button
              size="sm"
              variant="danger"
              class="ml-auto"
              :disabled="!online || !d.cleanupAgentReady || !l.cleanupReady || busy"
              :title="!d.cleanupAgentReady ? 'Needs agent 0.16.2 or later' : !l.cleanupReady ? `The agent's tunnel isn't serving ${l.name} yet` : undefined"
              :loading="removeOld.isPending.value && removeOld.variables.value === l.unit"
              @click="confirmRemoveOld(l)"
            >
              Remove old install
            </Button>
          </li>
        </ul>
        <p class="border-t border-border px-3 py-2 text-xs text-fg-muted">
          Removes the old service or Windows task and its configs (which hold the tunnel token), logs and frpc, so re-running the old installer can't start a second
          tunnel. Only once the agent's tunnel is serving the name.
        </p>
      </div>

      <p v-if="note" class="text-sm text-warn">{{ note }}</p>
      <p v-if="actionError" class="text-sm text-bad">{{ errorMessage(actionError) }}</p>
    </div>
  </Card>

  <Modal v-model:open="adding" title="Publish a name">
    <form class="space-y-4" @submit.prevent="add.mutate()">
      <Field label="Name" :hint="nameHint">
        <Input v-model="form.name" mono placeholder="acme" />
      </Field>
      <Field label="Client" hint="Optional. Links the name to a client in the dashboard, so its requests count under that client.">
        <Input v-model="form.client" mono list="tunnel-clients" placeholder="codename" />
        <datalist id="tunnel-clients"><option v-for="c in codenames" :key="c" :value="c" /></datalist>
      </Field>
      <div class="grid grid-cols-2 gap-3">
        <Field label="Front end port" hint="Where the admin is served on this machine."><Input v-model="form.frontendPort" mono /></Field>
        <Field label="Backend port" hint="Where the API listens."><Input v-model="form.backendPort" mono /></Field>
      </div>
      <p v-if="add.error.value" class="text-sm text-bad">{{ errorMessage(add.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="adding = false">Cancel</Button>
        <Button type="submit" :loading="add.isPending.value" :disabled="!nameOk">Publish</Button>
      </div>
    </form>
  </Modal>

  <TaskModal v-model:task-id="taskId" @finished="refresh" />
</template>
