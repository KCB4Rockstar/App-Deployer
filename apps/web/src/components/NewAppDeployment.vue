<script setup lang="ts">
// Deploys an app other than VEC (the License Plate Reader, say) for a client, new or existing: the server, where its
// database goes (a cluster for a cloud server, the machine's own Postgres for a local one) and each component's version.
import {computed, reactive, watch} from 'vue'
import {useRouter} from 'vue-router'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {AlertTriangle} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {useComponentVersions} from '@/lib/versions'
import Modal from '@/components/ui/Modal.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'
import Button from '@/components/ui/Button.vue'
import Badge from '@/components/ui/Badge.vue'

const open = defineModel<boolean>('open', {required: true})
/** Preset to an existing client (from its page). */
const props = defineProps<{codename?: string}>()
const router = useRouter()

const opts = useQuery({queryKey: ['deployments.formOptions'], queryFn: () => trpc.deployments.formOptions.query(), enabled: open})
const apps = computed(() => (opts.data.value?.apps ?? []).filter((a) => !a.vec))

const form = reactive({
  appId: '',
  clientMode: 'existing' as 'existing' | 'new',
  codename: '',
  displayName: '',
  serverKind: 'local' as 'droplet' | 'local',
  serverId: '',
  clusterId: '',
  settings: '',
})
/** KEY=value lines; blank lines and # comments are skipped. */
const settings = computed(() =>
  form.settings
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const i = l.indexOf('=')
      return i > 0 ? {key: l.slice(0, i).trim(), value: l.slice(i + 1).trim()} : {key: l, value: ''}
    }),
)
const badSetting = computed(() => settings.value.find((s) => !/^[A-Z_][A-Z0-9_]*$/.test(s.key))?.key ?? null)
const picked = reactive<Record<string, {on: boolean; version: string}>>({})

watch(open, (o) => {
  if (!o) return
  form.codename = props.codename ?? ''
  form.clientMode = props.codename ? 'existing' : form.clientMode
})
watch(
  () => opts.data.value,
  (o) => {
    if (!o) return
    form.appId ||= apps.value[0]?.id ?? ''
    form.clusterId ||= o.clusters[0]?.id ?? ''
  },
  {immediate: true},
)

const app = computed(() => apps.value.find((a) => a.id === form.appId))
const components = computed(() => (opts.data.value?.components ?? []).filter((c) => c.appId === form.appId))
const versions = useComponentVersions(() => components.value.filter((c) => c.deployable).map((c) => c.key), open)
watch(
  components,
  (cs) => {
    for (const c of cs) picked[c.key] ??= {on: c.deployable, version: ''}
  },
  {immediate: true},
)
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

/** Existing clients that don't have this app yet. */
const clientChoices = computed(() => (opts.data.value?.clients ?? []).filter((c) => !c.apps.includes(form.appId)))
const codename = computed(() => form.codename.toLowerCase().trim())
const codenameOk = computed(() => /^[a-z][a-z0-9-]{1,30}$/.test(codename.value))
const servers = computed(() =>
  (opts.data.value?.servers ?? [])
    .filter((s) => s.kind === form.serverKind)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, {sensitivity: 'base', numeric: true})),
)
watch(() => form.serverKind, () => {
  if (!servers.value.some((s) => s.id === form.serverId)) form.serverId = ''
})
const server = computed(() => servers.value.find((s) => s.id === form.serverId))
const blockedBy = (s: {online: boolean; appNotReady: string | null; appNotReadyShort: string | null}) =>
  s.appNotReadyShort ?? (s.appNotReady ? 'not ready' : s.online ? null : 'offline')
const chosen = computed(() => components.value.filter((c) => c.deployable && picked[c.key]?.on).map((c) => ({key: c.key, version: picked[c.key]!.version})))
const needsDb = computed(() => components.value.some((c) => c.needsDatabase && picked[c.key]?.on))
const missingRequired = computed(() => components.value.filter((c) => c.required && !picked[c.key]?.on).map((c) => c.name))

const canSubmit = computed(
  () =>
    !!app.value &&
    codenameOk.value &&
    (form.clientMode === 'existing' || form.displayName.trim()) &&
    server.value &&
    !blockedBy(server.value) &&
    (!needsDb.value || form.serverKind === 'local' || form.clusterId) &&
    chosen.value.length &&
    chosen.value.every((c) => c.version) &&
    !missingRequired.value.length &&
    !badSetting.value,
)

const create = useMutation({
  mutationFn: () =>
    trpc.deployments.createApp.mutate({
      appId: form.appId,
      codename: codename.value,
      displayName: form.clientMode === 'new' ? form.displayName.trim() : undefined,
      serverId: form.serverId,
      clusterId: needsDb.value && form.serverKind === 'droplet' ? form.clusterId : null,
      components: chosen.value,
      settings: settings.value,
    }),
  onSuccess: (r) => {
    open.value = false
    router.push({name: 'client', params: {codename: codename.value}, query: {app: r.app, task: r.taskId}})
  },
})
const selectClass = 'h-9 w-full rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted'
</script>

<template>
  <Modal v-model:open="open" title="Deploy an app" description="Another app than VEC for a client: its database, DNS, then each component." wide>
    <div v-if="opts.data.value" class="space-y-4">
      <p v-if="!apps.length" class="flex items-center gap-2 rounded-md border border-warn/40 bg-warn/8 p-3 text-sm">
        <AlertTriangle class="size-4 shrink-0 text-warn" />No other apps yet. Add one in Settings → Apps &amp; components.
      </p>
      <template v-else>
        <Field label="App">
          <select v-model="form.appId" :class="selectClass">
            <option v-for="a in apps" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
        </Field>

        <div class="space-y-2">
          <div v-if="!props.codename" class="flex gap-4 text-sm">
            <label class="flex items-center gap-1.5"><input v-model="form.clientMode" type="radio" value="existing" /> Existing client</label>
            <label class="flex items-center gap-1.5"><input v-model="form.clientMode" type="radio" value="new" /> New client</label>
          </div>
          <Field v-if="form.clientMode === 'existing'" label="Client">
            <select v-model="form.codename" :class="selectClass" :disabled="!!props.codename">
              <option value="" disabled>Choose a client</option>
              <option v-for="c in clientChoices" :key="c.codename" :value="c.codename">{{ c.displayName }} ({{ c.codename }})</option>
              <option v-if="props.codename && !clientChoices.some((c) => c.codename === props.codename)" :value="props.codename">{{ props.codename }}</option>
            </select>
          </Field>
          <div v-else class="grid grid-cols-2 gap-3">
            <Field label="Codename" hint="Lowercase; in its hostnames and container names."><Input v-model="form.codename" mono placeholder="guesthouse" /></Field>
            <Field label="Display name"><Input v-model="form.displayName" /></Field>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <Field label="Where">
            <select v-model="form.serverKind" :class="selectClass">
              <option value="local">A machine at the client's site</option>
              <option value="droplet">A cloud server</option>
            </select>
          </Field>
          <Field label="Server">
            <select v-model="form.serverId" :class="selectClass">
              <option value="" disabled>Choose a server</option>
              <option v-for="s in servers" :key="s.id" :value="s.id" :disabled="!!blockedBy(s)">
                {{ s.name }}{{ blockedBy(s) ? ` (${blockedBy(s)})` : '' }}
              </option>
            </select>
          </Field>
        </div>
        <Field v-if="needsDb && form.serverKind === 'droplet'" label="Database cluster" :hint="`A database ${app?.key}_${codename || '<codename>'} is created on it.`">
          <select v-model="form.clusterId" :class="selectClass">
            <option v-for="c in opts.data.value.clusters" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </Field>
        <p v-else-if="needsDb" class="text-xs text-fg-muted">
          Its database {{ app?.key }}_{{ codename || '&lt;codename&gt;' }} is created on the machine's own Postgres.
        </p>

        <div class="space-y-2">
          <p class="text-xs font-medium text-fg-muted">Components</p>
          <div v-for="c in components" :key="c.key" class="flex items-center gap-3 text-sm">
            <label class="flex min-w-48 items-center gap-2">
              <input v-model="picked[c.key]!.on" type="checkbox" :disabled="!c.deployable" />
              {{ c.name }}
              <Badge v-if="c.required">required</Badge>
            </label>
            <select v-if="picked[c.key]" v-model="picked[c.key]!.version" :class="[selectClass, 'w-40']" :disabled="!picked[c.key]!.on">
              <option value="" disabled>version</option>
              <option v-for="v in versions.data.value?.[c.key]?.versions ?? []" :key="v" :value="v">{{ v }}</option>
            </select>
            <span v-if="versions.data.value?.[c.key]?.error" class="text-xs text-bad">{{ versions.data.value[c.key]!.error }}</span>
            <span v-else-if="versions.data.value && !versions.data.value[c.key]?.versions.length && c.deployable" class="text-xs text-fg-muted">
              no release yet (tag one vX.Y.Z)
            </span>
            <span v-if="!c.deployable" class="text-xs text-fg-muted">no image set</span>
          </div>
          <p v-if="missingRequired.length" class="text-xs text-bad">{{ missingRequired.join(' and ') }} required.</p>
        </div>

        <Field
          label="Settings"
          :error="badSetting ? `${badSetting} isn't a setting name (UPPER_CASE letters, digits and _)` : null"
          hint="The containers' environment, KEY=value per line, saved (as secrets) before the first deploy; edit them later on the client's page. DATABASE_URL and PORT are set for you. {{internal:<component key>}} is another component's internal address."
        >
          <textarea
            v-model="form.settings"
            rows="5"
            spellcheck="false"
            class="w-full rounded-md border border-border bg-panel px-3 py-2 font-mono text-xs"
            :placeholder="'API_URL={{internal:lpr-server}}/api\nWORKER_API_KEY=…\nCAMERA_HOST=192.168.0.13\nCAMERA_USER=lpr\nCAMERA_PASSWORD=…'"
          />
        </Field>

        <p v-if="create.error.value" class="text-sm text-bad">{{ errorMessage(create.error.value) }}</p>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" @click="open = false">Cancel</Button>
          <Button :disabled="!canSubmit" :loading="create.isPending.value" @click="create.mutate()">Deploy {{ app?.name }}</Button>
        </div>
      </template>
    </div>
  </Modal>
</template>
