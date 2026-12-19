<script setup lang="ts">
// A local server's databases: the ones its pm2 apps' .env files name, which are backed up (to the machine's own
// disk, and to the backup bucket when off-site copies are on), and their backups.
import {computed, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes, dateTime} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Modal from '@/components/ui/Modal.vue'
import Input from '@/components/ui/Input.vue'
import TaskModal from '@/components/TaskModal.vue'

const props = defineProps<{
  serverId: string
  online: boolean
  /** Only this database and its backups (a client's page, for a client in containers on a local machine). */
  database?: string
  title?: string
  description?: string
}>()
const qc = useQueryClient()
const q = useQuery({
  queryKey: computed(() => ['localBackups.server', props.serverId]),
  queryFn: () => trpc.localBackups.server.query({serverId: props.serverId}),
  refetchInterval: (q) =>
    q.state.data?.backups.some((b) => b.status === 'running' || b.offsite === 'uploading' || b.offsite === 'waiting') ? 5000 : 30_000,
})
const data = computed(() => {
  const v = q.data.value
  if (!v || !props.database) return v
  return {
    ...v,
    databases: v.databases.filter((d) => (d.tracked?.database ?? d.found?.database) === props.database),
    backups: v.backups.filter((b) => b.databaseName === props.database),
  }
})
const reload = () => qc.invalidateQueries({queryKey: ['localBackups.server', props.serverId]})
const taskId = ref<string | null>(null)
function started(r: {taskId: string}) {
  taskId.value = r.taskId
  void reload()
  void qc.invalidateQueries({queryKey: ['servers.get', props.serverId]})
}

const actionError = ref<string | null>(null)
const onError = (e: unknown) => (actionError.value = errorMessage(e))

// Starting to back one up: asks who it belongs to (a label), since a local server's apps aren't dashboard clients.
const adding = ref<{database: string; host: string; port: number; apps: string[]} | null>(null)
const addLabel = ref('')
const add = useMutation({
  mutationFn: () => trpc.localBackups.add.mutate({serverId: props.serverId, database: adding.value!.database, host: adding.value!.host, port: adding.value!.port, label: addLabel.value}),
  onSuccess: () => {
    adding.value = null
    void reload()
  },
})
const setServer = useMutation({
  mutationFn: (v: {nightly?: boolean; offsite?: boolean}) => trpc.localBackups.setServer.mutate({serverId: props.serverId, ...v}),
  onSuccess: () => reload(),
  onError,
})
const remove = useMutation({
  mutationFn: (id: string) => trpc.localBackups.remove.mutate({id}),
  onSuccess: () => reload(),
  onError,
})
const backupNow = useMutation({
  mutationFn: (id: string) => trpc.localBackups.backupNow.mutate({id}),
  onSuccess: started,
  onError,
})
const upload = useMutation({
  mutationFn: (backupId: string) => trpc.localBackups.upload.mutate({backupId}),
  onSuccess: started,
  onError,
})
const download = useMutation({
  mutationFn: (backupId: string) => trpc.localBackups.download.mutate({backupId}),
  onSuccess: (r) => window.open(r.url, '_blank', 'noopener'),
  onError,
})
// Restoring a backup over its database (typed confirmation, like a client's restore).
type LocalBackupRow = NonNullable<typeof data.value>['backups'][number]
const restoring = ref<LocalBackupRow | null>(null)
const confirmText = ref('')
const restore = useMutation({
  mutationFn: () => trpc.localBackups.restore.mutate({backupId: restoring.value!.id, confirm: confirmText.value}),
  onSuccess: (r) => {
    restoring.value = null
    started(r)
  },
})
function askRestore(b: LocalBackupRow) {
  restoring.value = b
  confirmText.value = ''
  restore.reset()
}
/** Whether a backup can be restored: its database is still backed up and on the machine, and the dump is somewhere. */
function restorable(b: LocalBackupRow) {
  const d = data.value?.databases.find((x) => x.tracked?.id === b.localDatabaseId)
  return b.status === 'succeeded' && !!d?.found?.onMachine && !d.found.windows && (b.onServer || b.offsite === 'uploaded')
}
const restoringApps = computed(() => {
  const f = data.value?.databases.find((x) => x.tracked?.id === restoring.value?.localDatabaseId)?.found
  return [...(f?.pm2Names.filter((n) => !/^meil/i.test(n)).map((n) => `pm2 app ${n}`) ?? []), ...(f?.deployments ?? []).map((c) => `${c}'s containers that use it`)]
})

// Another task on the server turns a new one away with a message; this only greys out the obvious cases.
const canRun = computed(() => props.online && !!data.value?.agentReady && !data.value.backups.some((b) => b.status === 'running' || b.offsite === 'uploading'))

function stopBacking(id: string, name: string) {
  if (confirm(`Stop backing up ${name}? Its backups stay listed, and the dumps already on the server stay there.`)) remove.mutate(id)
}

const offsiteTone = (o: string) => (o === 'uploaded' ? 'ok' : o === 'failed' ? 'bad' : o === 'off' ? 'neutral' : 'warn')
const offsiteText: Record<string, string> = {off: 'not uploaded', waiting: 'waiting', uploading: 'uploading…', uploaded: 'uploaded', failed: 'upload failed'}
</script>

<template>
  <Card
    :title="title ?? 'Databases'"
    :description="description ?? `Found in the .env files of this server's pm2 apps (and the settings of deployments in containers here). The ones being backed up are dumped to this machine's disk (/var/backups/deployer-agent) with its own pg_dump; with Off-site on, each dump is then uploaded to the backup bucket. The database password stays on the machine.`"
    flush
  >
    <template v-if="data" #actions>
      <label class="flex items-center gap-2 text-xs" title="Back this server's databases up every night (when nightly backups are on in Settings)">
        <input type="checkbox" :checked="data.serverNightly" :disabled="setServer.isPending.value" @change="setServer.mutate({nightly: ($event.target as HTMLInputElement).checked})" />
        Nightly
      </label>
      <label class="flex items-center gap-2 text-xs" title="Upload each backup to the backup bucket. Turn off for a site whose internet can't take it; backups are still saved on the machine.">
        <input type="checkbox" :checked="data.serverOffsite" :disabled="setServer.isPending.value" @change="setServer.mutate({offsite: ($event.target as HTMLInputElement).checked})" />
        Off-site
      </label>
    </template>
    <template v-if="data">
      <div class="space-y-2 px-4 pt-3 text-sm empty:hidden">
        <p v-if="!data.agentReady" class="rounded-md bg-warn/10 px-3 py-2 text-warn">
          Backups here need agent {{ data.since }} or later. Update the agent above when it's safe to.
        </p>
        <p v-else-if="!data.pgDump && data.databases.some((d) => d.found?.onMachine)" class="rounded-md bg-warn/10 px-3 py-2 text-warn">
          pg_dump isn't installed on this machine, so its databases can't be backed up yet (it comes with Postgres, or install the postgresql-client package).
        </p>
        <p v-if="!data.nightly.enabled" class="text-xs text-fg-muted">
          Nightly backups are off for the whole dashboard (Settings → Deploy → Backups), so only Back up now runs.
        </p>
        <p v-if="!data.bucket" class="text-xs text-fg-muted">The backup bucket isn't set up, so dumps stay on this machine only.</p>
        <p v-else-if="!data.serverOffsite" class="text-xs text-fg-muted">Off-site is off for this server: backups stay on this machine only.</p>
        <p v-if="!data.serverNightly" class="text-xs text-fg-muted">Nightly is off for this server: only Back up now runs.</p>
        <p v-if="actionError" class="text-bad">{{ actionError }}</p>
      </div>

      <p v-if="!data.databases.length" class="px-4 py-4 text-sm text-fg-muted">
        No databases found. The agent looks for DB2_DATABASE in the .env in each pm2 app's folder{{ data.agentReady ? '' : ' (from agent ' + data.since + ')' }}.
      </p>
      <table v-else class="mt-2 w-full text-sm">
        <thead class="border-y border-border text-left text-xs text-fg-muted">
          <tr>
            <th class="px-4 py-2 font-medium">Database</th>
            <th class="px-4 py-2 font-medium">Size</th>
            <th class="px-4 py-2 font-medium">Last backup</th>
            <th class="px-4 py-2 font-medium">Off-site copy</th>
            <th class="px-4 py-2"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in data.databases" :key="d.key" class="border-b border-border last:border-0 align-top">
            <td class="px-4 py-2.5">
              <span class="font-mono font-medium">{{ d.tracked?.database ?? d.found?.database }}</span>
              <span v-if="d.tracked?.label" class="ml-2">{{ d.tracked.label }}</span>
              <p class="text-xs text-fg-muted">
                {{ d.found?.host ?? d.tracked?.host }}:{{ d.found?.port ?? d.tracked?.port }}
                <template v-if="d.found"> · {{ d.found.pm2Names.join(', ') }}</template>
                <Badge
                  v-if="d.found?.windows"
                  class="ml-1"
                  title="Windows' own Postgres, used by a pm2 for Windows app. Backed up with Windows' pg_dump; restoring it from here isn't supported."
                  >Windows</Badge
                >
                <Badge v-if="d.found && !d.found.onMachine" tone="warn" class="ml-1" title="The .env points at another machine. It can still be backed up from here if this machine can reach it.">not on this machine</Badge>
                <Badge v-if="!d.found" tone="warn" class="ml-1">no longer in any .env</Badge>
              </p>
            </td>
            <td class="tabular px-4 py-2.5">
              <span v-if="d.found?.sizeBytes != null">{{ bytes(d.found.sizeBytes) }}</span>
              <span v-else-if="d.found?.sizeError" class="text-xs text-bad" :title="d.found.sizeError">can't connect</span>
              <span v-else class="text-fg-muted">—</span>
            </td>
            <td class="px-4 py-2.5">
              <template v-if="d.lastBackup">
                <span :title="dateTime(d.lastBackup.createdAt)">{{ ago(d.lastBackup.createdAt) }}</span>
                <span class="ml-1 text-xs text-fg-muted">{{ bytes(d.lastBackup.sizeBytes) }}</span>
              </template>
              <span v-else-if="d.tracked" class="text-fg-muted">none yet</span>
              <p v-if="d.lastFailed" class="text-xs text-bad" :title="d.lastFailed.error ?? d.lastFailed.offsiteError ?? ''">
                {{ d.lastFailed.status === 'failed' ? 'last backup failed' : 'last upload failed' }} {{ ago(d.lastFailed.createdAt) }}
              </p>
            </td>
            <td class="px-4 py-2.5 text-xs">
              <template v-if="d.tracked">
                <span v-if="d.lastOffsite" class="text-fg-muted" :title="dateTime(d.lastOffsite.uploadedAt)">{{ ago(d.lastOffsite.uploadedAt) }}</span>
                <span v-else-if="data.serverOffsite && data.bucket && d.lastBackup" class="text-warn">none yet</span>
                <span v-else class="text-fg-muted">—</span>
              </template>
            </td>
            <td class="px-4 py-2.5 text-right whitespace-nowrap">
              <template v-if="d.tracked">
                <Button size="sm" variant="secondary" :disabled="!canRun || !d.found" :loading="backupNow.isPending.value && backupNow.variables.value === d.tracked.id" @click="(actionError = null), backupNow.mutate(d.tracked.id)">
                  Back up now
                </Button>
                <Button size="sm" variant="ghost" class="ml-1" @click="stopBacking(d.tracked.id, d.tracked.database)">Stop</Button>
              </template>
              <Button
                v-else-if="d.found"
                size="sm"
                @click="(adding = {database: d.found.database, host: d.found.host, port: d.found.port, apps: [...d.found.pm2Names, ...(d.found.deployments ?? []).map((c) => `deployment ${c}`)]}), (addLabel = ''), add.reset()"
              >
                Back up
              </Button>
            </td>
          </tr>
        </tbody>
      </table>

      <template v-if="data.backups.length">
        <p class="border-t border-border bg-muted/40 px-4 py-1.5 text-xs font-medium text-fg-muted">
          Backups · kept {{ data.nightly.localKeepDays }} days on this machine; nightly ones listed and kept off-site {{ data.nightly.keepDays }} days
        </p>
        <table class="w-full text-sm">
          <tbody>
            <tr v-for="b in data.backups" :key="b.id" class="border-t border-border">
              <td class="px-4 py-2" :title="dateTime(b.createdAt)">{{ ago(b.createdAt) }}</td>
              <td class="px-4 py-2 font-mono text-xs">{{ b.databaseName }}</td>
              <td class="px-4 py-2 text-xs text-fg-muted">{{ b.reason }}<template v-if="b.reason === 'manual' && b.requestedBy"> · {{ b.requestedBy }}</template></td>
              <td class="tabular px-4 py-2">{{ b.sizeBytes ? bytes(b.sizeBytes) : '' }}</td>
              <td class="px-4 py-2">
                <Badge v-if="b.status === 'running'" tone="warn">dumping…</Badge>
                <Badge v-else-if="b.status === 'failed'" tone="bad" :title="b.error ?? ''">failed</Badge>
                <Badge v-else-if="b.onServer" tone="ok">on server</Badge>
                <Badge v-else title="Deleted from the server (older than the kept days), or the inventory hasn't caught up">not on server</Badge>
              </td>
              <td class="px-4 py-2">
                <Badge v-if="b.status === 'succeeded'" :tone="offsiteTone(b.offsite)" :title="b.offsiteError ?? ''">{{ offsiteText[b.offsite] }}</Badge>
              </td>
              <td class="px-4 py-2 text-right whitespace-nowrap">
                <button v-if="b.taskId" type="button" class="text-xs text-fg-muted hover:underline" @click="taskId = b.taskId">log</button>
                <button
                  v-if="b.status === 'succeeded' && b.onServer && (b.offsite === 'failed' || b.offsite === 'off') && data.bucket"
                  type="button"
                  class="ml-3 text-xs hover:underline disabled:opacity-50"
                  :disabled="!canRun || upload.isPending.value"
                  @click="(actionError = null), upload.mutate(b.id)"
                >
                  upload
                </button>
                <button v-if="b.offsite === 'uploaded'" type="button" class="ml-3 text-xs hover:underline" @click="download.mutate(b.id)">download</button>
                <button
                  v-if="restorable(b)"
                  type="button"
                  class="ml-3 text-xs hover:underline disabled:opacity-50"
                  :disabled="!canRun || !data.restoreReady"
                  :title="data.restoreReady ? 'Restore the database to this backup' : `Restoring needs agent ${data.restoreSince} or later`"
                  @click="askRestore(b)"
                >
                  restore
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </template>
    </template>
  </Card>

  <Modal
    :open="!!adding"
    title="Back up this database"
    :description="adding ? `${adding.database} on ${adding.host}:${adding.port}, used by ${adding.apps.join(', ')}. It follows this server's Nightly and Off-site switches.` : ''"
    @update:open="(v) => !v && (adding = null)"
  >
    <form @submit.prevent="add.mutate()">
      <label class="mb-1 block text-xs text-fg-muted" for="ldb-label">Whose is it? (optional, e.g. the app's name)</label>
      <Input id="ldb-label" v-model="addLabel" maxlength="80" autocomplete="off" />
      <div class="mt-4 flex gap-2">
        <Button type="submit" :loading="add.isPending.value">Start backing up</Button>
        <Button type="button" variant="ghost" @click="adding = null">Cancel</Button>
      </div>
      <p v-if="add.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(add.error.value) }}</p>
    </form>
  </Modal>
  <Modal :open="!!restoring" :title="`Restore ${restoring?.databaseName}?`" wide @update:open="(v) => !v && (restoring = null)">
    <template v-if="restoring">
      <p class="mb-3 text-sm">
        Puts {{ restoring.databaseName }} back to the backup of <strong>{{ dateTime(restoring.createdAt) }}</strong>
        ({{ restoring.onServer ? 'the dump on this machine' : 'its off-site copy, downloaded to the machine' }}).
      </p>
      <ol class="mb-3 list-decimal space-y-1 pl-5 text-sm">
        <li>The database as it is now is backed up first (listed as "pre-restore"), so this can be undone by restoring that one.</li>
        <li>The backup is restored into a separate copy on the same Postgres while the apps keep running. If that fails, nothing changes.</li>
        <li>
          It stops <span class="font-mono">{{ restoringApps.join(', ') || 'the apps using it' }}</span> for a few seconds while the copy takes the database's
          place, then starts them again.
        </li>
      </ol>
      <p class="mb-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm">Anything written to the database after this backup is gone from it afterwards (it stays in the pre-restore backup).</p>
      <label class="mb-1 block text-xs text-fg-muted" for="ldb-confirm">Type <span class="font-mono">{{ restoring.databaseName }}</span> to confirm</label>
      <Input id="ldb-confirm" v-model="confirmText" autocomplete="off" />
      <div class="mt-4 flex gap-2">
        <Button variant="danger" :disabled="confirmText !== restoring.databaseName" :loading="restore.isPending.value" @click="restore.mutate()">
          Back up current, then restore
        </Button>
        <Button variant="ghost" @click="restoring = null">Cancel</Button>
      </div>
      <p v-if="restore.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(restore.error.value) }}</p>
    </template>
  </Modal>
  <TaskModal v-model:task-id="taskId" @finished="reload" />
</template>
