<script setup lang="ts">
// Server setup checklist, agent updates, and the tasks they start (with live output).
import {computed, nextTick, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {ArrowUpCircle, CheckCircle2, CircleDashed, Ban, Wrench} from 'lucide-vue-next'
import type {SetupCheck, SetupStep} from '@deployer/shared'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import {taskClient, taskLabel, taskTone} from '@/lib/tasks'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Modal from '@/components/ui/Modal.vue'
import CopyBlock from '@/components/ui/CopyBlock.vue'
import Input from '@/components/ui/Input.vue'

const props = defineProps<{
  serverId: string
  online: boolean
  setup: SetupCheck[] | undefined
  agentVersion: string | null
  latestAgentVersion: string | null
  agentUpdateAvailable: boolean
  agentCanSelfUpdate: boolean
  manualUpdateCommand: string
  /** A local server: Docker is left out of "Set up everything" and asks first (see installStep). */
  local?: boolean
  /** A local server's name on its network and whether avahi answers <name>.local (agents from 0.19.0). */
  localName?: {hostname: string; mdns: boolean} | null
  /** Windows, running the agent in WSL: the name is Windows' computer name. */
  wsl?: boolean
  /** A backend runs on pm2 here. Without one the print libraries aren't needed: containers have them in their image. */
  printNeeded?: boolean
}>()

const STEPS: Record<SetupStep, {label: string; about: string}> = {
  updates: {
    label: "Updates don't restart apps",
    about: "Ubuntu's automatic updates still install every day, but never restart pm2 or Docker (and every app with them). Restarting after an update is left to you.",
  },
  swap: {label: 'Swap file', about: "2 GB, so deploys aren't killed when memory runs short."},
  print: {
    label: 'Print service libraries',
    about: "The libraries and fonts the print service's headless browser needs (libgbm1, libnss3, libcups2, fonts-liberation and others), for backends pm2 runs here. Only installs packages; restarts nothing.",
  },
  docker: {
    label: 'Docker',
    about: "Docker Engine and compose from Docker's apt repository, with log rotation, the deployer network and /opt/deployer.",
  },
  caddy: {
    label: 'Caddy',
    about: 'Web server on ports 80 and 443 that gets and renews HTTPS certificates for every deployment. Replaces nginx and certbot.',
  },
  meilisearch: {
    label: 'Meilisearch',
    about: "Search engine shared by this server's deployments. Each one gets its own key that only reaches its own index.",
  },
  'caddy-local': {
    label: 'Caddy (behind the tunnel)',
    about: 'Serves the containers on 127.0.0.1:8090, where the tunnel brings their traffic. nginx keeps ports 80 and 443 for what it serves today.',
  },
  'meilisearch-local': {
    label: 'Meilisearch for containers',
    about: "Search engine for this machine's containers, on 127.0.0.1:7701. A Meilisearch already run by pm2 is left alone.",
  },
  'postgres-local': {
    label: 'Postgres for apps',
    about: "PostgreSQL (Ubuntu's package) on 127.0.0.1:5432, for apps that keep their database on this machine, such as the License Plate Reader. VEC clients moved from pm2 keep the Postgres they had. Skipped if another Postgres already answers on 5432.",
  },
  'wsl-mirrored': {
    label: "WSL's mirrored networking",
    about: "Lets containers here reach what Windows itself serves on localhost, such as its Postgres: needed to move an app pm2 for Windows runs into containers. Also lets a browser on this machine open local network access at the machine's own address. Sets networkingMode=mirrored and hostAddressLoopback=true in .wslconfig (backed up first) and restarts WSL.",
  },
}
/** On a local server these wait until a client moves to containers there, so "Set up everything" leaves them out. */
const LOCAL_ON_REQUEST = new Set<SetupStep>(['docker', 'caddy-local', 'meilisearch-local', 'wsl-mirrored', 'postgres-local'])

const qc = useQueryClient()
const tasks = useQuery({
  queryKey: computed(() => ['servers.tasks', props.serverId]),
  queryFn: () => trpc.servers.tasks.query({id: props.serverId}),
  refetchInterval: (q) => (q.state.data?.some((t) => t.status === 'running') ? 2000 : 15_000),
})
const running = computed(() => tasks.data.value?.find((t) => t.status === 'running') ?? null)
/** A missing step that isn't needed here: the print libraries with no backend on pm2. */
/**
 * Steps that don't apply to a local server: the public Caddy on ports 80/443 (a local server's Caddy is caddy-local,
 * whose container has the same name, so this row would read "done" anyway) and the cloud Meilisearch.
 */
const CLOUD_ONLY = new Set<string>(['caddy', 'meilisearch'])
const shown = computed(() => (props.setup ?? []).filter((c) => !(props.local && CLOUD_ONLY.has(c.step))))
const notNeeded = (c: SetupCheck) => c.step === 'print' && c.state === 'missing' && !props.printNeeded
const pending = computed(
  () => props.setup?.filter((c) => c.state === 'missing' && !notNeeded(c) && !(props.local && LOCAL_ON_REQUEST.has(c.step))) ?? [],
)
// On a machine at a client's site, Docker adds its own networks (172.17.0.0/16 and up). If the site's network or VPN
// uses those addresses, the machine can stop reaching them, which can include how it's reached remotely.
function installStep(step: SetupStep) {
  if (
    props.local &&
    step === 'docker' &&
    !confirm(
      [
        'Install Docker on this local machine?',
        "Docker adds networks in 172.17.0.0/16 and up. If the client's office network or VPN uses 172.16-172.31 addresses, this machine can stop reaching them, possibly including your remote access. Check first on the machine with: ip -4 addr",
        "It's only needed once clients run here in containers.",
      ].join('\n\n'),
    )
  )
    return
  if (
    step === 'wsl-mirrored' &&
    !confirm(
      [
        "Turn on WSL's mirrored networking and restart WSL?",
        'The agent, the tunnel and any containers here stop for about a minute while WSL restarts, so the client sites published through this machine are briefly unreachable. Apps run by Windows itself (pm2 for Windows) keep running.',
        "If another WSL distro is running, WSL isn't restarted and it applies when Windows next restarts.",
      ].join('\n\n'),
    )
  )
    return
  runSetup.mutate([step])
}

// When a task finishes, the agent sends a fresh inventory; reload the server to show it.
watch(running, (now, before) => {
  if (before && !now) setTimeout(() => qc.invalidateQueries({queryKey: ['servers.get', props.serverId]}), 1500)
})

const openTaskId = ref<string | null>(null)
function started(r: {taskId: string}) {
  openTaskId.value = r.taskId
  qc.invalidateQueries({queryKey: ['servers.tasks', props.serverId]})
}
const runSetup = useMutation({
  mutationFn: (steps?: SetupStep[]) => trpc.servers.runSetup.mutate({id: props.serverId, steps}),
  onSuccess: started,
})
const updateAgent = useMutation({
  mutationFn: () => trpc.servers.updateAgent.mutate({id: props.serverId}),
  onSuccess: started,
})
const actionError = computed(() => runSetup.error.value ?? updateAgent.error.value)

// ---- the machine's .local name (sites without a fixed address)
const MACHINE_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
const nameInput = ref('')
watch(
  () => props.localName?.hostname,
  (h) => (nameInput.value = (h ?? '').toLowerCase()),
  {immediate: true},
)
const wantedName = computed(() => nameInput.value.trim().toLowerCase())
const renames = computed(() => !!props.localName && wantedName.value !== props.localName.hostname.toLowerCase())
const nameDone = computed(() => !!props.localName?.mdns && !renames.value)
function askLocalName() {
  const n = wantedName.value
  const msg = renames.value
    ? `Rename this machine from ${props.localName!.hostname} to ${n}, and answer ${n}.local on its network?\n\nThis changes the machine's hostname (hostnamectl and /etc/hosts) and installs avahi-daemon. Anything on the network that reaches it by its old name stops doing so. No app is restarted.`
    : `Answer ${n}.local on this machine's network?\n\nThis installs avahi-daemon (and opens UDP 5353 if ufw is on). The machine's name stays ${n}. No app is restarted.`
  if (confirm(msg)) setLocalName.mutate(n)
}
const setLocalName = useMutation({
  mutationFn: (name: string) => trpc.servers.setLocalName.mutate({id: props.serverId, name}),
  onSuccess: started,
})

// ---- task output
const task = useQuery({
  queryKey: computed(() => ['servers.task', openTaskId.value]),
  queryFn: () => trpc.servers.task.query({taskId: openTaskId.value!}),
  enabled: computed(() => !!openTaskId.value),
  refetchInterval: (q) => (q.state.data?.status === 'running' ? 1000 : false),
})
const taskOpen = computed({get: () => !!openTaskId.value, set: (v) => !v && (openTaskId.value = null)})
const outputEl = ref<HTMLElement | null>(null)
watch(
  () => task.data.value?.output,
  async () => {
    const el = outputEl.value
    const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 40
    await nextTick()
    if (atBottom && outputEl.value) outputEl.value.scrollTop = outputEl.value.scrollHeight
  },
)

const tone = taskTone
</script>

<template>
  <div class="space-y-6">
    <!-- agent version -->
    <div
      v-if="agentUpdateAvailable"
      class="flex flex-wrap items-center gap-3 rounded-lg border border-warn/40 bg-warn/8 px-4 py-3 text-sm"
    >
      <ArrowUpCircle class="size-4 text-warn" />
      <span>Agent {{ latestAgentVersion }} is available. This server runs {{ agentVersion }}.</span>
      <Button
        v-if="agentCanSelfUpdate"
        size="sm"
        class="ml-auto"
        :disabled="!online || !!running"
        :loading="updateAgent.isPending.value"
        @click="updateAgent.mutate()"
      >
        Update agent
      </Button>
      <div v-else class="w-full">
        <p class="mb-2 text-fg-muted">
          This version can't update itself yet. Run this once on the server; later updates are a button here.
        </p>
        <CopyBlock :text="manualUpdateCommand" />
      </div>
    </div>

    <Card title="Server setup" description="What a server needs before clients can be deployed to it.">
      <template #actions>
        <Button
          v-if="pending.length"
          size="sm"
          :disabled="!online || !!running"
          :loading="runSetup.isPending.value"
          @click="runSetup.mutate(undefined)"
        >
          <Wrench class="size-4" />Set up everything
        </Button>
        <Badge v-else-if="setup" tone="ok">ready</Badge>
      </template>

      <p v-if="!setup" class="text-sm text-fg-muted">
        This agent ({{ agentVersion ?? 'unknown version' }}) doesn't report setup yet. Update it to 0.2.0 or later.
      </p>
      <ul v-else class="divide-y divide-border">
        <li v-for="c in shown" :key="c.step" class="flex items-start gap-3 py-3">
          <CheckCircle2 v-if="c.state === 'done'" class="mt-0.5 size-4 shrink-0 text-ok" />
          <Ban v-else-if="c.state === 'blocked'" class="mt-0.5 size-4 shrink-0 text-fg-muted" />
          <CircleDashed v-else class="mt-0.5 size-4 shrink-0 text-warn" />
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium">{{ STEPS[c.step].label }}</p>
            <p v-if="notNeeded(c)" class="text-xs text-fg-muted">
              Not needed here: no backend runs on pm2 on this server, and backends in containers have these in their image.
              Install it only if a backend will run on pm2 here.
            </p>
            <p v-else class="text-xs text-fg-muted">{{ c.state === 'done' ? STEPS[c.step].about : c.detail || STEPS[c.step].about }}</p>
          </div>
          <Badge v-if="c.state === 'done'" tone="ok" title="This machine already has it, whether set up here or before. Nothing to do.">in place</Badge>
          <Badge v-else-if="c.state === 'blocked'">not possible yet</Badge>
          <Button v-else-if="notNeeded(c)" size="sm" variant="ghost" :disabled="!online || !!running" @click="installStep(c.step)">
            Install anyway
          </Button>
          <Button
            v-else
            size="sm"
            variant="secondary"
            :disabled="!online || !!running"
            @click="installStep(c.step)"
          >
            {{ c.detail?.includes('installed but') ? 'Finish' : 'Install' }}
          </Button>
        </li>
      </ul>
      <p v-if="actionError" class="mt-3 text-sm text-bad">{{ errorMessage(actionError) }}</p>
      <p v-else-if="!online && setup" class="mt-3 text-xs text-fg-muted">The agent is offline, so nothing can be installed right now.</p>
    </Card>

    <Card v-if="local" title="Name on the site's network" description="For sites without a fixed address: people there reach the machine at <name>.local (such as homeserver.local:1000) through mDNS.">
      <p v-if="!localName" class="text-sm text-fg-muted">Needs agent 0.19.0 or later, which reports the machine's name. Update the agent first.</p>
      <template v-else>
        <p class="text-sm">
          The machine is named <span class="font-mono">{{ localName.hostname }}</span>.
          <template v-if="localName.mdns">
            <CheckCircle2 class="inline size-4 align-text-bottom text-ok" /> It answers
            <span class="font-mono">{{ localName.hostname.toLowerCase() }}.local</span> on its network.
          </template>
          <template v-else-if="wsl"> Windows answers <span class="font-mono">{{ localName.hostname.toLowerCase() }}.local</span> itself on most networks.</template>
          <template v-else> It doesn't answer a .local name yet (avahi isn't running).</template>
        </p>
        <p v-if="wsl" class="mt-2 text-xs text-fg-muted">On Windows the name is the computer's name: rename it in Windows' settings, not here.</p>
        <div v-else class="mt-3 flex flex-wrap items-center gap-2">
          <Input v-model="nameInput" mono class="w-56" placeholder="homeserver" />
          <span class="font-mono text-sm text-fg-muted">.local</span>
          <Button
            size="sm"
            :variant="nameDone ? 'secondary' : 'primary'"
            :disabled="!online || !!running || !MACHINE_NAME.test(wantedName) || nameDone"
            :loading="setLocalName.isPending.value"
            @click="askLocalName"
          >
            {{ nameDone ? 'In use' : renames ? 'Rename and turn on .local' : `Turn on ${wantedName}.local` }}
          </Button>
          <span v-if="wantedName && !MACHINE_NAME.test(wantedName)" class="text-xs text-bad">Letters, digits and dashes only.</span>
        </div>
        <p v-if="setLocalName.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(setLocalName.error.value) }}</p>
      </template>
    </Card>

    <Card v-if="tasks.data.value?.length" title="Tasks" flush>
      <ul class="divide-y divide-border">
        <li
          v-for="t in tasks.data.value"
          :key="t.id"
          class="flex cursor-pointer items-center gap-3 px-4 py-2.5 text-sm hover:bg-muted/60"
          @click="openTaskId = t.id"
        >
          <Badge :tone="tone(t.status)">{{ t.status }}</Badge>
          <span
            class="w-24 shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-center text-xs"
            :class="taskClient(t) ? 'font-mono' : 'text-fg-muted'"
            :title="taskClient(t) ? `For client ${taskClient(t)}` : 'The server itself'"
          >
            {{ taskClient(t) ?? 'server' }}
          </span>
          <span class="font-medium">{{ taskLabel(t) }}</span>
          <span v-if="t.error" class="min-w-0 truncate text-xs text-bad" :title="t.error">{{ t.error }}</span>
          <span class="ml-auto shrink-0 text-xs text-fg-muted">{{ t.requestedBy }} · {{ ago(t.createdAt) }}</span>
        </li>
      </ul>
    </Card>

    <Modal v-model:open="taskOpen" :title="task.data.value ? taskLabel(task.data.value) : 'Task'" wide>
      <template v-if="task.data.value">
        <div class="mb-3 flex items-center gap-2 text-sm">
          <Badge :tone="tone(task.data.value.status)">{{ task.data.value.status }}</Badge>
          <span class="text-xs text-fg-muted">started {{ ago(task.data.value.createdAt) }} by {{ task.data.value.requestedBy }}</span>
        </div>
        <pre
          ref="outputEl"
          class="max-h-[50vh] overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap"
        >{{ task.data.value.output || (task.data.value.status === 'running' ? 'Waiting for output…' : 'No output.') }}</pre>
        <p v-if="task.data.value.error" class="mt-3 text-sm text-bad">{{ task.data.value.error }}</p>
      </template>
    </Modal>
  </div>
</template>
