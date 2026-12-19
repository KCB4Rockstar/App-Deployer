<script setup lang="ts">
// Deploys an app, new or existing: the server, where its
// database goes (a cluster for a cloud server, the machine's own Postgres for a local one) and each component's version.
import {computed, reactive, ref, watch} from 'vue'
import {useRouter} from 'vue-router'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {AlertTriangle, Check} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {useComponentVersions} from '@/lib/versions'
import Modal from '@/components/ui/Modal.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'
import Button from '@/components/ui/Button.vue'
import Badge from '@/components/ui/Badge.vue'

const open = defineModel<boolean>('open', {required: true})
/** appId: the app to start with (from its card on the Apps page). */
const props = defineProps<{appId?: string}>()
const router = useRouter()

const opts = useQuery({queryKey: ['deployments.formOptions'], queryFn: () => trpc.deployments.formOptions.query(), enabled: open})
const apps = computed(() => (opts.data.value?.apps ?? []).filter((a) => !a.vec))
// Other deployments of the chosen app, to copy the environment from (on the server; values aren't shown here).
const deployments = useQuery({queryKey: ['deployments.list'], queryFn: () => trpc.deployments.list.query(), enabled: open})
const copyEnvFrom = ref('')
const copyChoices = computed(() => (deployments.data.value ?? []).filter((d) => d.appKey === app.value?.key))

const form = reactive({
  appId: '',
  codename: '',
  /** Its hostnames' main name; follows the codename until it's edited. */
  mainName: '',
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
  form.codename = ''
  form.displayName = ''
  codenameEdited.value = false
  if (props.appId) form.appId = props.appId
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
watch(() => form.appId, () => (copyEnvFrom.value = ''))

// The settings the app's deployer.json declares, written into the box for a new deployment: defaults filled in,
// optional ones commented out, generated secrets left to the server. Replaced when another app is chosen, unless edited.
type Declared = {key: string; description?: string; value?: string; generate: boolean; required?: boolean}
const isRequired = (s: Declared) => s.required ?? (!s.generate && s.value === undefined)
function template(declared: Declared[]) {
  return declared
    .map((s) => {
      const about = s.description ? `# ${s.key}: ${s.description}` : null
      const line = s.generate
        ? `# ${s.key} is generated (a random secret) unless set here`
        : s.value !== undefined
          ? `${s.key}=${s.value}`
          : isRequired(s)
            ? `${s.key}=`
            : `# ${s.key}=`
      return [about, line].filter(Boolean).join('\n')
    })
    .join('\n')
}
const lastTemplate = ref('')
watch(
  app,
  (a) => {
    if (form.settings.trim() && form.settings !== lastTemplate.value) return
    lastTemplate.value = form.settings = template((a?.settings ?? []) as Declared[])
  },
  {immediate: true},
)
/** Required declared settings with no value in the box (an environment copied from another deployment has them). */
const missingSettings = computed(() =>
  copyEnvFrom.value
    ? []
    : ((app.value?.settings ?? []) as Declared[]).filter((d) => isRequired(d) && !settings.value.some((s) => s.key === d.key && s.value)).map((d) => d.key),
)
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

// The codename follows the name (NTac test → ntac-test) until it's edited.
const codenameEdited = ref(false)
watch(() => form.displayName, (n) => {
  if (!codenameEdited.value) form.codename = n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 31)
})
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

// The hostnames the main name gives, checked by the API (valid, not in DNS, not used elsewhere) as it's typed.
const mainEdited = ref(false)
watch(codename, (c) => {
  if (!mainEdited.value) form.mainName = c
})
const mainName = computed(() => form.mainName.toLowerCase().trim())
const checkedName = ref('')
let timer: ReturnType<typeof setTimeout> | undefined
watch(mainName, (n) => {
  clearTimeout(timer)
  timer = setTimeout(() => (checkedName.value = n), 300)
}, {immediate: true})
const nameCheck = useQuery({
  queryKey: computed(() => ['deployments.checkName', form.appId, checkedName.value, form.serverId, chosen.value.map((c) => c.key).join(',')]),
  queryFn: () =>
    trpc.deployments.checkName.query({appId: form.appId, mainName: checkedName.value, serverId: form.serverId || null, components: chosen.value.map((c) => c.key)}),
  enabled: computed(() => open.value && !!form.appId && !!checkedName.value && chosen.value.length > 0),
})
// Names only held by nginx or their own DNS records can be taken over, once the box is ticked.
const takeOver = ref(false)
const takeOverNames = computed(() => nameCheck.data.value?.takeOver ?? [])
watch(checkedName, () => (takeOver.value = false))
const nameFits = computed(
  () =>
    checkedName.value === mainName.value &&
    !nameCheck.isFetching.value &&
    nameCheck.data.value?.problems.length === 0 &&
    (!takeOverNames.value.length || takeOver.value),
)

const canSubmit = computed(
  () =>
    !!app.value &&
    codenameOk.value &&
    !!form.displayName.trim() &&
    server.value &&
    !blockedBy(server.value) &&
    (!needsDb.value || form.serverKind === 'local' || form.clusterId) &&
    chosen.value.length &&
    chosen.value.every((c) => c.version) &&
    !missingRequired.value.length &&
    nameFits.value &&
    !badSetting.value &&
    !missingSettings.value.length,
)

const create = useMutation({
  mutationFn: () =>
    trpc.deployments.createApp.mutate({
      appId: form.appId,
      codename: codename.value,
      mainName: mainName.value,
      takeOver: takeOverNames.value.length > 0 && takeOver.value,
      copyEnvFrom: copyEnvFrom.value || null,
      displayName: form.displayName.trim(),
      serverId: form.serverId,
      clusterId: needsDb.value && form.serverKind === 'droplet' ? form.clusterId : null,
      components: chosen.value,
      settings: settings.value,
    }),
  onSuccess: (r) => {
    open.value = false
    router.push({name: 'deployment', params: {codename: codename.value}, query: {app: r.app, task: r.taskId}})
  },
})
const selectClass = 'h-9 w-full rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted'
</script>

<template>
  <Modal v-model:open="open" title="Deploy an app" description="A new deployment of one of your apps: its database, DNS, then each component." wide>
    <div v-if="opts.data.value" class="space-y-4">
      <p v-if="!apps.length" class="flex items-center gap-2 rounded-md border border-warn/40 bg-warn/8 p-3 text-sm">
        <AlertTriangle class="size-4 shrink-0 text-warn" />No apps yet. Make one of your GitHub repos deployable in Settings → Apps.
      </p>
      <template v-else>
        <Field label="App">
          <select v-model="form.appId" :class="selectClass">
            <option v-for="a in apps" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
        </Field>

        <div class="grid grid-cols-2 gap-3">
          <Field label="Name" hint="What it's called here."><Input v-model="form.displayName" placeholder="NTac test" /></Field>
          <Field label="Codename" hint="Lowercase; names its folder, containers and database.">
            <Input v-model="form.codename" mono placeholder="ntac-test" @input="codenameEdited = true" />
          </Field>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <Field label="Where">
            <select v-model="form.serverKind" :class="selectClass">
              <option value="local">A local server</option>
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
        <div class="space-y-1.5">
          <Field label="Main name" hint="Its web address: the first web component gets <name>.<zone>, the others <name>-<prefix>.<zone>. @ is the zone itself (and www).">
            <Input v-model="form.mainName" mono placeholder="shop" @input="mainEdited = true" />
          </Field>
          <ul v-if="nameCheck.data.value?.hosts.length" class="space-y-0.5 text-xs">
            <li v-for="h in nameCheck.data.value.hosts" :key="h.key" class="flex gap-2">
              <span class="w-32 text-fg-muted">{{ h.name }}</span><span class="font-mono">{{ h.hostname }}</span>
            </li>
          </ul>
          <p v-if="nameCheck.isFetching.value || checkedName !== mainName" class="text-xs text-fg-muted">Checking…</p>
          <ul v-else-if="nameCheck.data.value?.problems.length" class="space-y-0.5 text-xs text-bad">
            <li v-for="p in nameCheck.data.value.problems" :key="p">{{ p }}</li>
          </ul>
          <div v-else-if="takeOverNames.length" class="space-y-1.5 rounded-md border border-warn/40 bg-warn/8 p-2.5 text-xs">
            <p>In use today, and can be taken over:</p>
            <ul class="space-y-0.5">
              <li v-for="t in takeOverNames" :key="t.hostname"><span class="font-mono">{{ t.hostname }}</span> is {{ t.now.join(' and ') }}</li>
            </ul>
            <label class="flex items-start gap-2">
              <input v-model="takeOver" type="checkbox" class="mt-0.5" />
              <span>Take them over: the deploy replaces their DNS records with this server's tunnel (the old records are in the task's log). nginx keeps its site but stops getting their traffic.</span>
            </label>
          </div>
          <p v-if="nameFits && !takeOverNames.length" class="flex items-center gap-1 text-xs text-ok"><Check class="size-3.5" />Fits: free in DNS and not used by another deployment.</p>
          <p v-else-if="nameCheck.error.value" class="text-xs text-bad">{{ errorMessage(nameCheck.error.value) }}</p>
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
          v-if="copyChoices.length"
          label="Copy environment from"
          hint="Another deployment of this app: its environment is copied as it is (secrets stay secret). Settings below override it."
        >
          <select v-model="copyEnvFrom" :class="selectClass">
            <option value="">Nothing</option>
            <option v-for="d in copyChoices" :key="d.id" :value="d.id">{{ d.displayName }} ({{ d.codename }})</option>
          </select>
        </Field>

        <Field
          label="Settings"
          :error="
            badSetting
              ? `${badSetting} isn't a setting name (UPPER_CASE letters, digits and _)`
              : missingSettings.length
                ? `${app?.name} needs ${missingSettings.join(', ')} (its deployer.json asks for ${missingSettings.length === 1 ? 'it' : 'them'})`
                : null
          "
          hint="The containers' environment, KEY=value per line, saved (as secrets) before the first deploy; edit them later on the deployment's page. DATABASE_URL and PORT are set for you. {{url}} is this deployment's address, {{internal:<component key>}} another component's internal one."
        >
          <textarea
            v-model="form.settings"
            :rows="Math.min(16, Math.max(5, form.settings.split('\n').length + 1))"
            spellcheck="false"
            class="w-full rounded-md border border-border bg-panel px-3 py-2 font-mono text-xs"
            :placeholder="'API_URL={{internal:myapp-api}}/api\nSMTP_HOST=smtp.example.com\nSMTP_PASSWORD=…'"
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
