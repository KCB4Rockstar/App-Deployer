<script setup lang="ts">
// Deploying a static site from a zip: a new site (name, subdomain, server), or a new release of one (`code`). The zip
// is uploaded first and read by the dashboard, which suggests the site's folder (its top level, or a folder up to two
// down such as my-app/dist), its start file, and whether it's a built single-page app; each can be changed here.
import {computed, reactive, ref, watch} from 'vue'
import {useRouter} from 'vue-router'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {AlertTriangle, Check, FileArchive, UploadCloud} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import {dropSiteUpload, uploadSiteZip, type SiteUpload} from '@/lib/siteUpload'
import Modal from '@/components/ui/Modal.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'
import Button from '@/components/ui/Button.vue'

const open = defineModel<boolean>('open', {required: true})
const props = defineProps<{
  /** A new release of this site; without it, a new site. */
  code?: string
  /** The site's current settings, as the suggestions for a new release. */
  current?: {entry: string; spa: boolean}
}>()
const emit = defineEmits<{started: [taskId: string]}>()
const router = useRouter()
const isNew = computed(() => !props.code)

const opts = useQuery({queryKey: ['sites.formOptions'], queryFn: () => trpc.sites.formOptions.query(), enabled: open})

// ---- the form's values (the zip's suggestions fill some in)
const form = reactive({name: '', label: '', serverId: '', root: '', entry: '', spa: false})
const labelEdited = ref(false)
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)

// ---- the zip
const fileInput = ref<HTMLInputElement | null>(null)
const file = ref<File | null>(null)
const sent = ref(0)
const uploading = ref(false)
const uploadError = ref<string | null>(null)
const upload = ref<SiteUpload | null>(null)
const dragging = ref(false)
let abort: AbortController | null = null

function reset() {
  abort?.abort()
  if (upload.value) dropSiteUpload(upload.value.id)
  file.value = null
  upload.value = null
  uploadError.value = null
  sent.value = 0
  uploading.value = false
}
watch(open, (o) => {
  if (!o && !deploy.isSuccess.value) reset()
  if (o) deploy.reset()
})

async function pick(f: File | undefined | null) {
  if (!f) return
  reset()
  if (!/\.zip$/i.test(f.name)) {
    uploadError.value = 'Choose a .zip file'
    return
  }
  if (opts.data.value && f.size > opts.data.value.maxZip) {
    uploadError.value = `The zip is ${bytes(f.size)}; the most is ${bytes(opts.data.value.maxZip)}`
    return
  }
  file.value = f
  uploading.value = true
  abort = new AbortController()
  try {
    const u = await uploadSiteZip(f, (n) => (sent.value = n), abort.signal)
    upload.value = u
    form.root = u.analysis.root ?? ''
    form.entry = u.analysis.entry ?? ''
    form.spa = props.current && !isNew.value ? props.current.spa || u.analysis.spa : u.analysis.spa
    if (isNew.value && !form.name) form.name = f.name.replace(/\.zip$/i, '').replace(/[-_]+/g, ' ')
    if (isNew.value && !labelEdited.value) form.label = slug(form.name)
  } catch (e) {
    if (!abort.signal.aborted) uploadError.value = errorMessage(e)
    file.value = null
  } finally {
    uploading.value = false
  }
}
function onDrop(e: DragEvent) {
  dragging.value = false
  pick(e.dataTransfer?.files?.[0])
}

const analysis = computed(() => upload.value?.analysis ?? null)
const folder = computed(() => analysis.value?.folders.find((f) => f.path === form.root) ?? null)
watch(
  () => form.root,
  () => {
    const f = folder.value
    if (f && !f.htmlFiles.includes(form.entry)) form.entry = f.htmlFiles.find((h) => /^index\.html?$/i.test(h)) ?? f.htmlFiles[0] ?? ''
  },
)

// ---- the form
watch(
  () => opts.data.value,
  (o) => {
    if (o && !form.serverId) form.serverId = o.servers.find((s) => !s.problem)?.id ?? ''
  },
)
const label = computed(() => form.label.toLowerCase().trim())
const checked = ref('')
let timer: ReturnType<typeof setTimeout> | undefined
watch(label, (n) => {
  clearTimeout(timer)
  timer = setTimeout(() => (checked.value = n), 300)
})
const nameCheck = useQuery({
  queryKey: computed(() => ['sites.checkName', checked.value, form.serverId]),
  queryFn: () => trpc.sites.checkName.query({label: checked.value, serverId: form.serverId || null}),
  enabled: computed(() => open.value && isNew.value && !!checked.value),
})
const takeOver = ref(false)
const takeOverNames = computed(() => nameCheck.data.value?.takeOver ?? [])
watch(checked, () => (takeOver.value = false))
const nameFits = computed(
  () =>
    checked.value === label.value &&
    !nameCheck.isFetching.value &&
    nameCheck.data.value?.problems.length === 0 &&
    (!takeOverNames.value.length || takeOver.value),
)

const canDeploy = computed(
  () =>
    !!upload.value &&
    !!folder.value &&
    !!form.entry &&
    (!isNew.value || (!!form.name.trim() && !!form.serverId && nameFits.value)),
)

const deploy = useMutation({
  mutationFn: async () => {
    const base = {uploadId: upload.value!.id, root: form.root, entry: form.entry, spa: form.spa}
    if (isNew.value) {
      const r = await trpc.sites.create.mutate({...base, name: form.name.trim(), label: label.value, serverId: form.serverId, takeOver: takeOver.value})
      return {code: r.code, taskId: r.taskId}
    }
    const r = await trpc.sites.upload.mutate({...base, code: props.code!})
    return {code: props.code!, taskId: r.taskId}
  },
  onSuccess: (r) => {
    upload.value = null // the deploy uses it now
    open.value = false
    emit('started', r.taskId)
    if (isNew.value) router.push({name: 'site', params: {code: r.code}, query: {task: r.taskId}})
    reset()
  },
})

const pct = computed(() => (file.value?.size ? Math.round((sent.value / file.value.size) * 100) : 0))
const selectClass = 'h-9 w-full rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted'
const folderLabel = (p: string) => (p ? `${p}/` : 'The top of the zip')
</script>

<template>
  <Modal
    v-model:open="open"
    :title="isNew ? 'Deploy a static site' : 'Upload a new version'"
    :description="
      isNew
        ? 'A zip of a site: plain HTML, CSS and JavaScript, or a built app (a Vite or React dist folder). Its server\'s Caddy serves it under its own address.'
        : 'The new version replaces the one served now; the one before stays on the server, to go back to.'
    "
    wide
  >
    <div class="space-y-4">
      <div
        class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-5 text-center text-sm"
        :class="dragging ? 'border-accent bg-accent/5' : 'border-border'"
        @dragover.prevent="dragging = true"
        @dragleave="dragging = false"
        @drop.prevent="onDrop"
      >
        <input ref="fileInput" type="file" accept=".zip,application/zip" class="hidden" @change="pick(($event.target as HTMLInputElement).files?.[0])" />
        <template v-if="uploading && file">
          <FileArchive class="size-6 text-fg-muted" />
          <p class="font-medium">{{ file.name }}</p>
          <div class="h-1.5 w-64 overflow-hidden rounded-full bg-muted"><div class="h-full bg-accent transition-all" :style="{width: `${pct}%`}" /></div>
          <p class="tabular text-xs text-fg-muted">{{ sent === file.size ? 'Reading what\'s in it…' : `Uploading ${bytes(sent)} of ${bytes(file.size)}` }}</p>
        </template>
        <template v-else-if="upload">
          <FileArchive class="size-6 text-ok" />
          <p class="font-medium">{{ upload.fileName }}</p>
          <p class="text-xs text-fg-muted">{{ bytes(upload.size) }} · {{ analysis!.files.toLocaleString() }} files<template v-if="analysis!.kind"> · {{ analysis!.kind }}</template></p>
          <Button size="sm" variant="ghost" @click="fileInput?.click()">Choose another</Button>
        </template>
        <template v-else>
          <UploadCloud class="size-6 text-fg-muted" />
          <p>Drop a .zip here, or <button class="font-medium underline" @click="fileInput?.click()">choose one</button></p>
          <p class="text-xs text-fg-muted">The site's files can be at the top of the zip or in a folder inside it.</p>
        </template>
      </div>
      <p v-if="uploadError" class="text-sm text-bad">{{ uploadError }}</p>
      <ul v-if="analysis?.warnings.length" class="space-y-1">
        <li v-for="w in analysis.warnings" :key="w" class="flex gap-2 rounded-md border border-warn/40 bg-warn/8 p-2.5 text-xs">
          <AlertTriangle class="size-4 shrink-0 text-warn" />{{ w }}
        </li>
      </ul>

      <template v-if="analysis && analysis.folders.length">
        <div class="grid grid-cols-2 gap-3">
          <Field label="Site folder" hint="The folder in the zip whose files are the site.">
            <select v-model="form.root" :class="selectClass">
              <option v-for="f in analysis.folders" :key="f.path" :value="f.path">{{ folderLabel(f.path) }} ({{ f.files }} files)</option>
            </select>
          </Field>
          <Field
            label="Start file"
            :error="analysis.askEntry && form.root === analysis.root ? 'There\'s no index.html: choose the page the site opens with.' : null"
            hint="What the site's address opens."
          >
            <select v-model="form.entry" :class="selectClass">
              <option v-for="h in folder?.htmlFiles ?? []" :key="h" :value="h">{{ h }}</option>
            </select>
          </Field>
        </div>
        <label class="flex items-start gap-2 text-sm">
          <input v-model="form.spa" type="checkbox" class="mt-1" />
          <span>
            Single-page app
            <span class="block text-xs text-fg-muted">
              For a built app with its own routes (React Router, Vue Router): any address that isn't a file gets the start file, so /about works when
              opened or reloaded. Off: /about finds about.html or about/index.html, and anything else is "not found".
            </span>
          </span>
        </label>
      </template>

      <template v-if="isNew && opts.data.value">
        <div class="grid grid-cols-2 gap-3">
          <Field label="Name" hint="What it's called here."><Input v-model="form.name" placeholder="My portfolio" /></Field>
          <Field label="Server">
            <select v-model="form.serverId" :class="selectClass">
              <option value="" disabled>Choose a server</option>
              <option v-for="s in opts.data.value.servers" :key="s.id" :value="s.id" :disabled="!!s.problem">{{ s.name }}{{ s.problem ? ` (${s.problem})` : '' }}</option>
            </select>
          </Field>
        </div>
        <div class="space-y-1.5">
          <Field label="Subdomain" :hint="`Its address: <subdomain>.${opts.data.value.domain ?? 'your zone'}. @ is the zone itself (and www).`">
            <div class="flex items-center gap-2">
              <Input v-model="form.label" mono placeholder="portfolio" @input="labelEdited = true" />
              <span class="shrink-0 font-mono text-sm text-fg-muted">.{{ opts.data.value.domain }}</span>
            </div>
          </Field>
          <template v-if="checked">
            <p v-if="nameCheck.isFetching.value || checked !== label" class="text-xs text-fg-muted">Checking…</p>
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
                <span>Take them over: their DNS records are replaced by this server's (the old ones are in the task's log).</span>
              </label>
            </div>
            <p v-if="nameFits" class="flex items-center gap-1 text-xs text-ok">
              <Check class="size-3.5" />{{ nameCheck.data.value?.hosts.join(' and ') }} {{ nameCheck.data.value?.hosts.length === 1 ? 'is' : 'are' }} free.
            </p>
          </template>
        </div>
      </template>

      <p v-if="deploy.error.value" class="text-sm text-bad">{{ errorMessage(deploy.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="ghost" @click="open = false">Cancel</Button>
        <Button :disabled="!canDeploy" :loading="deploy.isPending.value" @click="deploy.mutate()">{{ isNew ? 'Deploy site' : 'Deploy this version' }}</Button>
      </div>
    </div>
  </Modal>
</template>
