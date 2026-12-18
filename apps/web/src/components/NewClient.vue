<script setup lang="ts">
// New client: codename, server, database cluster, and the components to install with their versions. The backend
// and admin can be deployed from here so far; the others are listed so the form keeps its final shape.
import {computed, reactive, ref, watch} from 'vue'
import {useRouter} from 'vue-router'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {AlertTriangle} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import {useComponentVersions} from '@/lib/versions'
import Modal from '@/components/ui/Modal.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'
import Button from '@/components/ui/Button.vue'
import Badge from '@/components/ui/Badge.vue'
import CapacityChecks from '@/components/CapacityChecks.vue'

const open = defineModel<boolean>('open', {required: true})
const router = useRouter()

const opts = useQuery({queryKey: ['deployments.formOptions'], queryFn: () => trpc.deployments.formOptions.query(), enabled: open})
const versions = useComponentVersions(() => (opts.data.value?.components ?? []).filter((c) => c.deployable).map((c) => c.key), open)

const form = reactive({codename: '', displayName: '', serverId: '', clusterId: ''})
const picked = reactive<Record<string, {on: boolean; version: string}>>({})

watch(
  () => opts.data.value,
  (o) => {
    if (!o) return
    for (const c of o.components) picked[c.key] ??= {on: c.deployable, version: ''}
    form.clusterId ||= o.clusters[0]?.id ?? ''
  },
  {immediate: true},
)
// Each component starts on its newest release. One with no release yet starts unticked.
watch(
  () => versions.data.value,
  (vs) => {
    if (!vs) return
    for (const [key, v] of Object.entries(vs)) {
      const p = picked[key]
      if (!p || p.version) continue
      if (v.versions[0]) p.version = v.versions[0]
      else p.on = false
    }
  },
  {immediate: true},
)

const codename = computed(() => form.codename.toLowerCase().trim())
const codenameOk = computed(() => /^[a-z][a-z0-9-]{1,30}$/.test(codename.value))
const server = computed(() => opts.data.value?.servers.find((s) => s.id === form.serverId))
type ServerChoice = {online: boolean; notReady: string | null; notReadyShort: string | null}
/** Why a server can't take a new client now (shown in the list, where it's greyed out), or null. */
const blockedBy = (s: ServerChoice) => s.notReadyShort ?? (s.notReady ? 'not ready' : s.online ? null : 'offline')
// Cloud servers or local machines, picked first; then that kind's servers in name order (ones not ready greyed out).
const serverKind = ref<'droplet' | 'local'>('droplet')
const kindCount = (k: 'droplet' | 'local') => (opts.data.value?.servers ?? []).filter((s) => s.kind === k).length
const serverChoices = computed(() =>
  (opts.data.value?.servers ?? [])
    .filter((s) => s.kind === serverKind.value)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, {sensitivity: 'base', numeric: true})),
)
watch(serverKind, () => {
  if (!serverChoices.value.some((s) => s.id === form.serverId)) form.serverId = ''
})
const blockedCount = computed(() => serverChoices.value.filter((s) => blockedBy(s)).length)
const chosen = computed(() =>
  (opts.data.value?.components ?? []).filter((c) => c.deployable && picked[c.key]?.on).map((c) => ({key: c.key, version: picked[c.key]!.version})),
)
const frontendWithoutApi = computed(() => {
  const comps = opts.data.value?.components ?? []
  const on = chosen.value.map((c) => comps.find((x) => x.key === c.key)?.kind)
  return on.includes('spa') && !on.includes('api')
})
const blockers = computed(() => {
  const o = opts.data.value
  if (!o) return []
  const out: string[] = []
  if (!o.registryReady) out.push('No GHCR pull token yet (Settings → Deploy).')
  if (o.missingShared.length) out.push(`${o.missingShared.join(' and ')} not set yet (Settings → Deploy).`)
  if (!o.baseDomain) out.push('No base DNS zone (Settings → Providers & DNS).')
  return out
})
// Room on the server and the cluster for one more client.
const capacity = useQuery({
  queryKey: computed(() => ['deployments.capacity', form.serverId, form.clusterId]),
  queryFn: () => trpc.deployments.capacity.query({serverId: form.serverId, clusterId: form.clusterId}),
  enabled: computed(() => open.value && !!form.serverId && !!form.clusterId),
})
const ignoreCapacity = ref(false)
watch(() => [form.serverId, form.clusterId], () => (ignoreCapacity.value = false))
const tooTight = computed(() => !!capacity.data.value?.some((c) => c.state === 'bad') && !ignoreCapacity.value)
const canSubmit = computed(
  () =>
    codenameOk.value &&
    form.displayName.trim() &&
    server.value &&
    !server.value.notReady &&
    server.value.online &&
    form.clusterId &&
    chosen.value.length &&
    chosen.value.every((c) => c.version) &&
    !frontendWithoutApi.value &&
    !tooTight.value &&
    !blockers.value.length,
)

const create = useMutation({
  mutationFn: () =>
    trpc.deployments.create.mutate({
      codename: codename.value,
      displayName: form.displayName.trim(),
      serverId: form.serverId,
      clusterId: form.clusterId,
      components: chosen.value,
      ignoreCapacity: ignoreCapacity.value,
    }),
  onSuccess: (r) => {
    open.value = false
    router.push({name: 'deployment', params: {codename: codename.value}, query: {task: r.taskId}})
  },
})
const confirming = ref(false)
watch(open, (v) => !v && (confirming.value = false))

const memLine = (s: {memTotalBytes: number | null; memUsedBytes: number | null}) =>
  s.memTotalBytes ? `${bytes(s.memUsedBytes ?? 0)} of ${bytes(s.memTotalBytes)} used` : ''
const selectClass = 'h-9 w-full rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted'
</script>

<template>
  <Modal v-model:open="open" title="New client" description="Creates its database and DNS, then installs the components you pick." wide>
    <div v-if="opts.data.value" class="space-y-4">
      <div v-if="blockers.length" class="space-y-1 rounded-md border border-warn/40 bg-warn/8 p-3 text-sm">
        <p v-for="b in blockers" :key="b" class="flex items-center gap-2"><AlertTriangle class="size-4 shrink-0 text-warn" />{{ b }}</p>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <Field label="Codename" :hint="codename ? `Database vec_${codename.replace(/-/g, '_')}` : 'Lowercase letters, digits and dashes.'" :error="form.codename && !codenameOk ? 'Lowercase letters, digits and dashes, starting with a letter' : null">
          <Input v-model="form.codename" placeholder="pilot" mono autocomplete="off" />
        </Field>
        <Field label="Display name"><Input v-model="form.displayName" placeholder="Pilot Ltd" autocomplete="off" /></Field>
      </div>

      <Field label="Server" :error="server?.notReady ?? (server && !server.online ? 'The agent is offline' : null)">
        <div class="mb-2 flex gap-4 text-sm" role="radiogroup" aria-label="Kind of server">
          <label class="flex items-center gap-1.5">
            <input v-model="serverKind" type="radio" value="droplet" class="accent-current" />Cloud server <span class="text-fg-muted">{{ kindCount('droplet') }}</span>
          </label>
          <label class="flex items-center gap-1.5">
            <input v-model="serverKind" type="radio" value="local" class="accent-current" />Local machine <span class="text-fg-muted">{{ kindCount('local') }}</span>
          </label>
        </div>
        <select v-model="form.serverId" :class="selectClass">
          <option value="" disabled>{{ serverKind === 'local' ? 'Choose a local machine' : 'Choose a cloud server' }}</option>
          <option
            v-for="s in serverChoices"
            :key="s.id"
            :value="s.id"
            :disabled="!!blockedBy(s)"
            :title="s.notReady ?? (s.online ? undefined : 'The agent is offline')"
          >
            {{ s.name }} · {{ memLine(s) }} · {{ s.deployments }} deployed, {{ s.pm2Count }} pm2{{ blockedBy(s) ? ` · ${blockedBy(s)}` : '' }}
          </option>
        </select>
        <p v-if="blockedCount" class="mt-1 text-xs text-fg-muted">
          {{ blockedCount }} greyed out: not ready for a client yet (setup, an agent update, or offline). See each server's page.
        </p>
      </Field>

      <Field label="Database cluster">
        <select v-model="form.clusterId" :class="selectClass">
          <option v-for="c in opts.data.value.clusters" :key="c.id" :value="c.id">{{ c.name }}</option>
        </select>
      </Field>

      <CapacityChecks
        v-if="form.serverId && form.clusterId"
        v-model:override="ignoreCapacity"
        :checks="capacity.data.value"
        :loading="capacity.isLoading.value"
        :error="capacity.error.value ? errorMessage(capacity.error.value) : null"
      />

      <div>
        <p class="mb-1.5 text-xs font-medium text-fg-muted">Components</p>
        <ul class="divide-y divide-border rounded-md border border-border">
          <li v-for="c in opts.data.value.components" :key="c.key" class="flex items-center gap-3 px-3 py-2 text-sm">
            <input v-if="picked[c.key]" v-model="picked[c.key]!.on" type="checkbox" :disabled="!c.deployable" />
            <div class="min-w-0 flex-1">
              <span :class="c.deployable ? 'font-medium' : 'text-fg-muted'">{{ c.name }}</span>
              <span class="ml-2 font-mono text-xs text-fg-muted">{{ c.defaultPrefix }}.{{ codename || '&lt;codename&gt;' }}.{{ opts.data.value.baseDomain }}</span>
            </div>
            <template v-if="c.deployable && picked[c.key]">
              <select
                v-model="picked[c.key]!.version"
                class="h-8 w-28 shrink-0 rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted"
                :disabled="!picked[c.key]!.on"
              >
                <option value="" disabled>version</option>
                <option v-for="v in versions.data.value?.[c.key]?.versions ?? []" :key="v" :value="v">{{ v }}</option>
              </select>
            </template>
            <Badge v-else>not yet</Badge>
          </li>
        </ul>
        <template v-for="c in opts.data.value.components" :key="c.key">
          <p v-if="versions.data.value?.[c.key]?.error" class="mt-1 text-xs text-bad">{{ c.name }}: {{ versions.data.value[c.key]!.error }}</p>
        </template>
        <p v-if="frontendWithoutApi" class="mt-1 text-xs text-warn">A frontend needs the backend: it talks to the backend's API.</p>
      </div>

      <div v-if="confirming" class="rounded-md border border-border bg-muted/60 p-3 text-sm">
        <p class="mb-2">This will:</p>
        <ul class="mb-3 list-disc space-y-0.5 pl-5 text-fg-muted">
          <li>create role and database <span class="font-mono">vec_{{ codename.replace(/-/g, '_') }}</span> on {{ opts.data.value.clusters.find((c) => c.id === form.clusterId)?.name }}</li>
          <li>add {{ server?.name }} to the cluster's trusted sources if it isn't already</li>
          <li>create DNS records on {{ opts.data.value.baseDomain }} pointing at {{ server?.name }}</li>
          <li>deploy {{ chosen.map((c) => `${c.key} ${c.version}`).join(', ') }}</li>
        </ul>
        <div class="flex gap-2">
          <Button :loading="create.isPending.value" @click="create.mutate()">Create {{ codename }}</Button>
          <Button variant="ghost" @click="confirming = false">Back</Button>
        </div>
      </div>
      <div v-else class="flex justify-end">
        <Button :disabled="!canSubmit" @click="confirming = true">Continue</Button>
      </div>
      <p v-if="create.error.value" class="text-sm text-bad">{{ errorMessage(create.error.value) }}</p>
    </div>
    <p v-else-if="opts.error.value" class="text-sm text-bad">{{ errorMessage(opts.error.value) }}</p>
  </Modal>
</template>
