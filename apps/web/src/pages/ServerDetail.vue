<script setup lang="ts">
import {computed, ref} from 'vue'
import {useRouter} from 'vue-router'
import type {SetupCheck} from '@deployer/shared'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {RefreshCw, KeyRound, Pencil, Trash2, ScrollText} from 'lucide-vue-next'
import {openLog} from '@/lib/logs'
import {trpc, errorMessage} from '@/lib/trpc'
import {pm2ClientsOn} from '@/lib/pm2Clients'
import {ago, bytes, duration, pct} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import OsIcon from '@/components/OsIcon.vue'
import AgentStatus from '@/components/AgentStatus.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'
import Modal from '@/components/ui/Modal.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import CopyBlock from '@/components/ui/CopyBlock.vue'
import ServerSetup from '@/components/ServerSetup.vue'
import ServerUsage from '@/components/ServerUsage.vue'
import RangeSwitch from '@/components/RangeSwitch.vue'
import RequestUsage from '@/components/RequestUsage.vue'
import RequestBreakdown from '@/components/RequestBreakdown.vue'
import ErrorHistory from '@/components/ErrorHistory.vue'
import TunnelPanel from '@/components/TunnelPanel.vue'
import CloudflareTunnelPanel from '@/components/CloudflareTunnelPanel.vue'
import LocalDatabases from '@/components/LocalDatabases.vue'
import ServerClients from '@/components/ServerClients.vue'
import ServerCleanup from '@/components/ServerCleanup.vue'

const props = defineProps<{id: string}>()
const usageHours = ref<6 | 24 | 168 | 720>(24)
const requestHours = ref<6 | 24 | 168 | 720>(24)
/** Agents from 0.8.0 read the backends' error logs. */
const logsOk = (v: string | null) => {
  const [major = 0, minor = 0] = (v ?? '0').split('.').map(Number)
  return major > 0 || minor >= 8
}
const router = useRouter()
const qc = useQueryClient()
const server = useQuery({
  queryKey: computed(() => ['servers.get', props.id]),
  queryFn: () => trpc.servers.get.query({id: props.id}),
  refetchInterval: 10_000,
})
const s = computed(() => server.data.value)
// Local servers publish through Cloudflare Tunnel when the base zone is on Cloudflare; frp's panel shows otherwise, or
// while frp is still installed on the machine.
const cfTunnel = useQuery({
  queryKey: computed(() => ['tunnels.cloudflare', props.id]),
  queryFn: () => trpc.tunnels.cloudflare.query({serverId: props.id}),
  enabled: computed(() => s.value?.kind === 'local'),
})
const inv = computed(() => s.value?.inventory ?? null)

const refresh = useMutation({
  mutationFn: () => trpc.servers.refreshInventory.mutate({id: props.id}),
  onSuccess: () => setTimeout(() => qc.invalidateQueries({queryKey: ['servers.get', props.id]}), 3000),
})

const newToken = ref<{installCommand: string; windowsInstallCommand: string} | null>(null)
// Ubuntu or Windows: a Windows machine runs the agent in WSL and is reinstalled from PowerShell.
const tokenOs = ref<'linux' | 'windows'>('linux')
const rotate = useMutation({
  mutationFn: () => trpc.servers.rotateToken.mutate({id: props.id}),
  onSuccess: (r) => {
    tokenOs.value = s.value?.facts?.wsl ? 'windows' : 'linux'
    newToken.value = r
  },
})
const tokenOpen = computed({get: () => !!newToken.value, set: (v) => !v && (newToken.value = null)})
const osTab = 'rounded-md px-3 py-1.5 text-sm'

const confirmRemove = ref(false)

// Rename: the name (and a local server's location) are only labels; nothing on the server changes.
const renaming = ref(false)
const renameForm = ref({name: '', location: ''})
function openRename() {
  renameForm.value = {name: s.value?.name ?? '', location: s.value?.location ?? ''}
  rename.reset()
  renaming.value = true
}
const rename = useMutation({
  mutationFn: () =>
    trpc.servers.rename.mutate({id: s.value!.id, name: renameForm.value.name.trim(), location: s.value?.kind === 'local' ? renameForm.value.location.trim() : undefined}),
  onSuccess: () => {
    renaming.value = false
    for (const k of ['servers.get', 'servers.list', 'fleet.get', 'metrics.resources', 'servers.agents']) void qc.invalidateQueries({queryKey: [k]})
  },
})
const remove = useMutation({
  mutationFn: () => trpc.servers.remove.mutate({id: props.id}),
  onSuccess: () => {
    qc.invalidateQueries({queryKey: ['servers.list']})
    router.push({name: 'servers'})
  },
})

/** Local servers don't get Caddy or the shared Meilisearch yet: they're reached through the tunnel, not ports 80/443. */
const LOCAL_STEPS = new Set(['updates', 'swap', 'print', 'docker', 'caddy-local', 'meilisearch-local', 'wsl-mirrored', 'postgres-local'])
const setupChecks = computed((): SetupCheck[] | undefined => {
  const all = inv.value?.setup
  if (!all) return all
  // Agents before 0.17.0 don't know the print service's libraries; show the step waiting for the update.
  const withPrint = all.some((c) => c.step === 'print')
    ? all
    : [...all, {step: 'print' as const, state: 'blocked' as const, detail: 'Needs agent 0.17.0 or later. Update the agent first.'}]
  // The local-machine steps are reported everywhere, but a cloud server has its own Caddy and Meilisearch.
  if (s.value?.kind !== 'local') return withPrint.filter((c) => !['caddy-local', 'meilisearch-local', 'wsl-mirrored', 'postgres-local'].includes(c.step))
  const checks = withPrint.filter((c) => LOCAL_STEPS.has(c.step))
  // Agents before 0.13.0 don't know the steps containers on a local machine need; show them waiting for the update.
  for (const step of ['caddy-local', 'meilisearch-local'] as const) {
    if (!checks.some((c) => c.step === step)) checks.push({step, state: 'blocked', detail: 'Needs agent 0.13.0 or later. Update the agent first.'})
  }
  if (!checks.some((c) => c.step === 'postgres-local'))
    checks.push({step: 'postgres-local', state: 'blocked', detail: 'Needs agent 0.31.0 or later. Update the agent first.'})
  if (s.value.facts?.wsl && !checks.some((c) => c.step === 'wsl-mirrored'))
    checks.push({step: 'wsl-mirrored', state: 'blocked', detail: 'Needs agent 0.16.0 or later. Update the agent first.'})
  return checks
})

/** Which found clients each pm2 app here serves (from DNS + nginx, the same list as the Clients page), by app name. */
const discovery = useQuery({queryKey: ['dns.discovery'], queryFn: () => trpc.dns.discovery.query({fresh: false})})
const pm2Clients = computed(() => pm2ClientsOn(discovery.data.value?.result?.clients, props.id, (inv.value?.pm2 ?? []).map((p) => p.name)))
/** pm2 apps or nginx sites (besides the default) left on the server: what the cleanup card is for. */
const hasLegacy = computed(() => !!inv.value?.pm2.length || !!inv.value?.nginx.some((x) => !x.file.endsWith('/default')))
const sortedPm2 = computed(() => [...(inv.value?.pm2 ?? [])].sort((a, b) => a.name.localeCompare(b.name)))
const sortedSites = computed(() =>
  [...(inv.value?.nginx ?? [])].sort((a, b) => (a.serverNames[0] ?? '').localeCompare(b.serverNames[0] ?? '')),
)
</script>

<template>
  <template v-if="s">
    <PageHeader
      :title="s.name"
      :description="
        [s.kind === 'local' ? `Local server${s.location ? ` at ${s.location}` : ''}${s.facts?.wsl ? ' (Windows, in WSL)' : ''}` : null, s.facts ? `${s.facts.os} · ${s.facts.cpus} vCPU · ${bytes(s.facts.memTotalBytes)} RAM` : null]
          .filter(Boolean)
          .join(' · ') || undefined
      "
    >
      <template #crumbs><RouterLink to="/servers" class="text-xs text-fg-muted hover:text-fg">Servers /</RouterLink></template>
      <template #icon><OsIcon :os="s.facts?.os" :wsl="s.facts?.wsl" /></template>
      <Button variant="secondary" :loading="refresh.isPending.value" :disabled="s.agentStatus !== 'online'" @click="refresh.mutate()">
        <RefreshCw class="size-4" />Refresh inventory
      </Button>
      <Button variant="secondary" :loading="rotate.isPending.value" @click="rotate.mutate()"><KeyRound class="size-4" />New agent token</Button>
      <Button variant="secondary" size="icon" aria-label="Rename" title="Rename" @click="openRename"><Pencil class="size-4" /></Button>
      <Button variant="danger" size="icon" aria-label="Remove server" title="Remove server" @click="confirmRemove = true"><Trash2 class="size-4" /></Button>
    </PageHeader>
    <p v-if="refresh.error.value" class="mb-4 text-sm text-bad">{{ errorMessage(refresh.error.value) }}</p>

    <div class="mb-6 grid grid-cols-4 gap-4">
      <div class="rounded-lg border border-border bg-panel p-4">
        <p class="text-xs text-fg-muted">Agent</p>
        <div class="mt-1.5"><AgentStatus :status="s.agentStatus" /></div>
        <p class="mt-1.5 text-xs text-fg-muted">{{ s.agentVersion ? `v${s.agentVersion} · ` : '' }}seen {{ ago(s.lastSeenAt) }}</p>
      </div>
      <div class="rounded-lg border border-border bg-panel p-4">
        <p class="text-xs text-fg-muted">Load / uptime</p>
        <p class="tabular mt-1 text-lg font-semibold">{{ s.heartbeat?.load1.toFixed(2) ?? '—' }}</p>
        <p class="text-xs text-fg-muted">up {{ duration(s.heartbeat?.uptimeSeconds) }}</p>
      </div>
      <div class="rounded-lg border border-border bg-panel p-4">
        <p class="text-xs text-fg-muted">Memory</p>
        <p class="tabular mt-1 text-lg font-semibold">
          {{ s.heartbeat && s.facts ? pct(s.heartbeat.memUsedBytes, s.facts.memTotalBytes) + '%' : '—' }}
        </p>
        <p class="text-xs text-fg-muted">{{ bytes(s.heartbeat?.memUsedBytes) }} used</p>
      </div>
      <div class="rounded-lg border border-border bg-panel p-4">
        <p class="text-xs text-fg-muted">Disks</p>
        <p v-for="d in s.heartbeat?.disks ?? []" :key="d.mount" class="tabular mt-1 text-sm">
          <span class="font-mono text-xs text-fg-muted">{{ d.mount }}</span>
          <span :class="['ml-2 font-medium', pct(d.usedBytes, d.totalBytes) > 85 && 'text-bad']">{{ pct(d.usedBytes, d.totalBytes) }}%</span>
          <span class="text-xs text-fg-muted"> of {{ bytes(d.totalBytes) }}</span>
        </p>
        <p v-if="!s.heartbeat" class="mt-1 text-lg font-semibold">—</p>
      </div>
    </div>

    <ServerClients v-if="s.agentStatus !== 'never_connected'" class="mb-6" :server-id="s.id" :pm2-clients="pm2Clients" />

    <ServerSetup
      v-if="s.agentStatus !== 'never_connected'"
      class="mb-6"
      :server-id="s.id"
      :online="s.connected"
      :setup="setupChecks"
      :agent-version="s.agentVersion"
      :latest-agent-version="s.latestAgentVersion"
      :agent-update-available="s.agentUpdateAvailable"
      :agent-can-self-update="s.agentCanSelfUpdate"
      :local="s.kind === 'local'"
      :local-name="inv?.localName ?? null"
      :wsl="!!s.facts?.wsl"
      :print-needed="s.printNeeded"
      :manual-update-command="s.manualUpdateCommand"
    />

    <div v-if="s.kind === 'local'" class="mb-6">
      <CloudflareTunnelPanel :server-id="s.id" :online="s.connected" />
    </div>
    <div v-if="inv?.tunnel || (s.kind === 'local' && cfTunnel.data.value && !cfTunnel.data.value.enabled)" class="mb-6">
      <TunnelPanel :server-id="s.id" :online="s.connected" />
    </div>

    <div v-if="s.kind === 'local' && s.agentStatus !== 'never_connected'" class="mb-6">
      <LocalDatabases :server-id="s.id" :online="s.connected" />
    </div>

    <div v-if="hasLegacy" class="mb-6">
      <ServerCleanup :server-id="s.id" :online="s.connected" />
    </div>

    <Card v-if="s.agentStatus !== 'never_connected'" class="mb-6" title="Usage" description="Recorded every 5 minutes while the dashboard runs.">
      <template #actions><RangeSwitch v-model="usageHours" /></template>
      <ServerUsage :server-id="s.id" :name="s.name" :hours="usageHours" />
    </Card>

    <Card v-if="s.agentStatus !== 'never_connected'" class="mb-6" title="Requests" description="From this server's access logs (Caddy and nginx), read every 2 minutes.">
      <template #actions><RangeSwitch v-model="requestHours" /></template>
      <RequestUsage :server-id="s.id" :hours="requestHours" :table="false" />
    </Card>

    <Card
      v-if="s.agentStatus !== 'never_connected'"
      class="mb-6"
      title="Requests by client"
      description="Every client and hostname this server answered for, over the same range. Click a column to sort."
      flush
    >
      <RequestBreakdown :server-id="s.id" :hours="requestHours" />
    </Card>

    <section v-if="s.agentStatus !== 'never_connected'" class="mb-6">
      <h2 class="mb-1 text-sm font-semibold">Errors and crashes</h2>
      <p class="mb-3 text-xs text-fg-muted">
        Crashes and restarts of the backends on this server<template v-if="!logsOk(s.agentVersion)">. Errors from their logs show once the agent is on 0.8.0 or later (it's on {{ s.agentVersion ?? 'an unknown version' }})</template><template v-else>, and the errors they log</template>.
      </p>
      <ErrorHistory :server-id="s.id" scroll />
    </section>

    <Empty
      v-if="!inv"
      title="No inventory yet"
      :body="s.agentStatus === 'never_connected' ? 'Install the agent on this server. If you lost the install command, issue a new agent token.' : 'Waiting for the agent to report.'"
    />
    <div v-else class="space-y-6">
      <div class="flex flex-wrap gap-2 text-xs">
        <Badge :tone="inv.docker.available ? 'ok' : 'neutral'">Docker {{ inv.docker.available ? inv.docker.version : 'not installed' }}</Badge>
        <Badge :tone="inv.meilisearch.running ? 'ok' : 'warn'">Meilisearch {{ inv.meilisearch.running ? inv.meilisearch.version ?? 'running' : 'not running' }}</Badge>
        <Badge>inventory {{ ago(s.inventoryAt) }}</Badge>
      </div>

      <Card title="pm2 processes" :description="`${sortedPm2.length} processes`" flush scroll>
        <p v-if="inv.pm2Error" class="p-4 text-sm text-warn">Couldn't read pm2: {{ inv.pm2Error }}</p>
        <table v-else class="w-full text-sm">
          <thead class="border-b border-border text-left text-xs text-fg-muted">
            <tr>
              <th class="px-4 py-2 font-medium">Name</th>
              <th class="px-4 py-2 font-medium">Status</th>
              <th class="px-4 py-2 font-medium">Port</th>
              <th class="px-4 py-2 font-medium">Node</th>
              <th class="px-4 py-2 text-right font-medium">Memory</th>
              <th class="px-4 py-2 text-right font-medium">CPU</th>
              <th class="px-4 py-2 text-right font-medium">Restarts</th>
              <th class="px-4 py-2 text-right font-medium">Uptime</th>
              <th class="px-4 py-2 font-medium">Folder</th>
              <th class="px-4 py-2"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in sortedPm2" :key="p.pmId" class="border-b border-border last:border-0">
              <td class="px-4 py-2 font-medium">
                <RouterLink
                  v-if="pm2Clients.get(p.name)?.length === 1"
                  :to="{name: 'foundClient', params: {codename: pm2Clients.get(p.name)![0]}}"
                  class="hover:underline"
                  :title="`Open ${pm2Clients.get(p.name)![0]}'s client page`"
                  >{{ p.name }}</RouterLink
                >
                <template v-else>
                  {{ p.name }}
                  <span v-if="pm2Clients.get(p.name)?.length" class="text-xs font-normal text-fg-muted">
                    ·
                    <template v-for="(c, i) in pm2Clients.get(p.name)" :key="c"
                      ><RouterLink :to="{name: 'foundClient', params: {codename: c}}" class="hover:underline">{{ c }}</RouterLink
                      ><template v-if="i < pm2Clients.get(p.name)!.length - 1">, </template></template
                    >
                  </span>
                </template>
              </td>
              <td class="px-4 py-2 whitespace-nowrap">
                <Badge :tone="p.status === 'online' ? 'ok' : 'bad'">{{ p.status }}</Badge>
                <Badge v-if="p.windows" class="ml-1" :title="`Run by pm2 for Windows (${p.user}); the dashboard only reads it`">Windows</Badge>
              </td>
              <td class="tabular px-4 py-2 font-mono text-xs">{{ p.port ?? '—' }}</td>
              <td class="px-4 py-2 font-mono text-xs text-fg-muted">{{ p.nodeVersion ?? '—' }}</td>
              <td class="tabular px-4 py-2 text-right">{{ bytes(p.memoryBytes) }}</td>
              <td class="tabular px-4 py-2 text-right">{{ p.cpuPercent }}%</td>
              <td :class="['tabular px-4 py-2 text-right', p.restarts > 20 && 'text-warn']">{{ p.restarts }}</td>
              <td class="tabular px-4 py-2 text-right text-fg-muted">{{ duration(p.uptimeSeconds) }}</td>
              <td class="max-w-64 truncate px-4 py-2 font-mono text-xs text-fg-muted" :title="p.cwd ?? ''">{{ p.cwd ?? '—' }}</td>
              <td class="px-4 py-1.5 text-right">
                <Button size="sm" variant="ghost" title="Open the live log in its own window" @click="openLog({serverId: s.id, pm2Name: p.name})"><ScrollText class="size-3.5" />Log</Button>
              </td>
            </tr>
          </tbody>
        </table>
      </Card>

      <Card title="nginx sites" :description="`${sortedSites.length} server blocks in sites-enabled`" flush scroll>
        <p v-if="inv.nginxError" class="p-4 text-sm text-warn">Couldn't read nginx: {{ inv.nginxError }}</p>
        <table v-else class="w-full text-sm">
          <thead class="border-b border-border text-left text-xs text-fg-muted">
            <tr>
              <th class="px-4 py-2 font-medium">Hostnames</th>
              <th class="px-4 py-2 font-medium">Serves</th>
              <th class="px-4 py-2 font-medium">TLS</th>
              <th class="px-4 py-2 font-medium">File</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(site, i) in sortedSites" :key="i" class="border-b border-border last:border-0">
              <td class="px-4 py-2">
                <div v-for="n in site.serverNames" :key="n" class="font-mono text-xs">{{ n }}</div>
              </td>
              <td class="px-4 py-2 font-mono text-xs">
                <span v-if="site.proxyPass">→ {{ site.proxyPass }}</span>
                <span v-else-if="site.root" class="text-fg-muted">{{ site.root }}</span>
                <span v-else class="text-fg-muted">redirect / other</span>
              </td>
              <td class="px-4 py-2"><Badge :tone="site.ssl ? 'ok' : 'neutral'">{{ site.ssl ? 'yes' : 'no' }}</Badge></td>
              <td class="px-4 py-2 font-mono text-xs text-fg-muted">{{ site.file }}</td>
            </tr>
          </tbody>
        </table>
      </Card>
    </div>

    <Modal v-model:open="tokenOpen" title="New agent token" description="The previous token no longer works. Reinstall with this command (it updates the agent in place)." wide>
      <template v-if="newToken">
        <div v-if="s.kind === 'local'" class="mb-3 flex gap-1">
          <button type="button" :class="[osTab, tokenOs === 'linux' ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']" @click="tokenOs = 'linux'">Ubuntu</button>
          <button type="button" :class="[osTab, tokenOs === 'windows' ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']" @click="tokenOs = 'windows'">Windows</button>
        </div>
        <template v-if="tokenOs === 'windows'">
          <p class="mb-2 text-sm">In PowerShell as Administrator on the machine. It keeps the existing <code class="font-mono">vec</code> WSL distro (restarting it for a few seconds) and updates the agent and its token.</p>
          <CopyBlock :text="newToken.windowsInstallCommand" />
        </template>
        <template v-else>
          <p v-if="s.kind === 'local'" class="mb-2 text-sm">On the machine, as root (or with sudo).</p>
          <CopyBlock :text="newToken.installCommand" />
        </template>
      </template>
    </Modal>

    <Modal v-model:open="renaming" title="Rename server" description="Only the dashboard's label changes. Nothing on the server is touched.">
      <form class="space-y-4" @submit.prevent="rename.mutate()">
        <Field label="Name"><Input v-model="renameForm.name" /></Field>
        <Field v-if="s.kind === 'local'" label="Location" hint="Optional. Where the machine is, e.g. the client's office."><Input v-model="renameForm.location" /></Field>
        <p v-if="rename.error.value" class="text-sm text-bad">{{ errorMessage(rename.error.value) }}</p>
        <div class="flex justify-end gap-2">
          <Button variant="secondary" @click="renaming = false">Cancel</Button>
          <Button type="submit" :loading="rename.isPending.value" :disabled="!renameForm.name.trim()">Save</Button>
        </div>
      </form>
    </Modal>

    <Modal v-model:open="confirmRemove" :title="`Remove ${s.name}?`" description="This only removes it from the dashboard and revokes its agent token. Nothing on the server is touched; uninstall the agent there with: sudo deployer-agent uninstall">
      <p v-if="remove.error.value" class="mb-3 text-sm text-bad">{{ errorMessage(remove.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="confirmRemove = false">Cancel</Button>
        <Button variant="danger" :loading="remove.isPending.value" @click="remove.mutate()">Remove</Button>
      </div>
    </Modal>
  </template>
  <p v-else-if="server.error.value" class="text-sm text-bad">{{ errorMessage(server.error.value) }}</p>
</template>
