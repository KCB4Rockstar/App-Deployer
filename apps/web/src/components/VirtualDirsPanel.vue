<script setup lang="ts">
// Virtual directories: URL paths of a deployment's web addresses served straight from folders on the server
// (fellaguy.in/IW3-usermaps/ from /srv/fileSharing/IW3-usermaps), by the server's Caddy, ahead of the app. Saving
// changes only that, without a rebuild or redeploy. Folders are read-only, from /srv, /var/www, /mnt or /media.
import {computed, ref, watch} from 'vue'
import {useMutation} from '@tanstack/vue-query'
import {Plus, Trash2} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Input from '@/components/ui/Input.vue'

type Dir = {path: string; folder: string; listing: boolean}
const props = defineProps<{
  deploymentId: string
  components: {key: string; name: string; hostnames: string[]; virtualDirs: Dir[]}[]
  agentReady: boolean
  busy: boolean
}>()
const emit = defineEmits<{started: [r: {taskId: string}]}>()

const web = computed(() => props.components.filter((c) => c.hostnames.length > 0))
const key = ref('')
watch(web, (w) => {
  if (!w.some((c) => c.key === key.value)) key.value = w[0]?.key ?? ''
}, {immediate: true})
const comp = computed(() => web.value.find((c) => c.key === key.value))

const rows = ref<Dir[]>([])
const load = () => (rows.value = (comp.value?.virtualDirs ?? []).map((d) => ({...d})))
watch(comp, load, {immediate: true, deep: true})

// "/IW3-usermaps/" and "IW3-usermaps" both mean /IW3-usermaps.
const clean = (d: Dir): Dir => ({path: '/' + d.path.trim().replace(/^\/+|\/+$/g, ''), folder: d.folder.trim().replace(/\/+$/, ''), listing: d.listing})
const cleaned = computed(() => rows.value.filter((d) => d.path.trim() || d.folder.trim()).map(clean))
const PATH = /^(\/[A-Za-z0-9._~-]+)+$/
const FOLDER = /^\/(srv|var\/www|mnt|media)\/[A-Za-z0-9._\/ -]+$/
const problem = computed(() => {
  for (const d of cleaned.value) {
    if (!PATH.test(d.path)) return `${d.path}: letters, digits, . _ ~ - and / only`
    if (!FOLDER.test(d.folder) || d.folder.includes('..')) return `${d.folder || '(no folder)'}: a folder under /srv, /var/www, /mnt or /media`
  }
  const paths = cleaned.value.map((d) => d.path.toLowerCase())
  if (new Set(paths).size !== paths.length) return 'A path is listed twice'
  return null
})
const dirty = computed(() => JSON.stringify(cleaned.value) !== JSON.stringify(comp.value?.virtualDirs ?? []))

const save = useMutation({
  mutationFn: () => trpc.deployments.setVirtualDirs.mutate({id: props.deploymentId, component: key.value, dirs: cleaned.value}),
  onSuccess: (r) => emit('started', r),
})
</script>

<template>
  <Card
    v-if="web.length"
    title="Virtual directories"
    description="URL paths served straight from folders on the server, ahead of the app (read-only; folders under /srv, /var/www, /mnt or /media). Saving changes only these: no rebuild or redeploy."
  >
    <div class="space-y-3 text-sm">
      <label v-if="web.length > 1" class="flex items-center gap-2">
        <span class="text-fg-muted">Component</span>
        <select v-model="key" class="h-8 rounded-md border border-border bg-panel px-2">
          <option v-for="c in web" :key="c.key" :value="c.key">{{ c.name }}</option>
        </select>
      </label>
      <p v-if="!agentReady" class="text-warn">Needs agent 0.37.0 or later on the server. Update it on the server's page.</p>

      <div v-if="rows.length" class="grid grid-cols-[1fr_1.4fr_auto_auto] items-center gap-2">
        <span class="text-xs text-fg-muted">Path</span>
        <span class="text-xs text-fg-muted">Folder on the server</span>
        <span class="text-xs text-fg-muted">File list</span>
        <span />
        <template v-for="(d, i) in rows" :key="i">
          <Input v-model="d.path" mono placeholder="/IW3-usermaps" aria-label="Path" />
          <Input v-model="d.folder" mono placeholder="/srv/fileSharing/IW3-usermaps" aria-label="Folder on the server" />
          <input v-model="d.listing" type="checkbox" class="justify-self-center" aria-label="Show a file list" />
          <button type="button" class="text-fg-muted hover:text-bad" aria-label="Remove" @click="rows.splice(i, 1)"><Trash2 class="size-4" /></button>
        </template>
      </div>
      <p v-else class="text-fg-muted">None. Every path goes to the app.</p>
      <p v-if="comp && rows.length" class="text-xs text-fg-muted">
        On {{ comp.hostnames.join(', ') }}: e.g. https://{{ comp.hostnames[0] }}{{ cleaned[0]?.path ?? '' }}/
      </p>

      <p v-if="problem" class="text-bad">{{ problem }}</p>
      <p v-if="save.error.value" class="text-bad">{{ errorMessage(save.error.value) }}</p>
      <div class="flex gap-2">
        <Button variant="secondary" size="sm" @click="rows.push({path: '', folder: '', listing: true})"><Plus class="size-4" />Add</Button>
        <Button v-if="dirty" variant="secondary" size="sm" @click="load">Undo</Button>
        <Button size="sm" :disabled="!dirty || !!problem || !agentReady || busy || save.isPending.value" @click="save.mutate()">Save and apply</Button>
      </div>
    </div>
  </Card>
</template>
