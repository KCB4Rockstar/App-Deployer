<script setup lang="ts">
// Adds or edits one component of an app other than VEC: how its container runs (image, port, health check, folders,
// migrate command, database).
import {computed, ref, watch} from 'vue'
import {useMutation, useQueryClient} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Modal from '@/components/ui/Modal.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'
import Button from '@/components/ui/Button.vue'

type Component = {
  id: string
  key: string
  name: string
  repo: string
  kind: string
  defaultPrefix: string
  image: string | null
  required: boolean
  port: number | null
  healthPath: string | null
  volumes: string[]
  serverFolders: {host: string; path: string}[]
  migrateCommand: string[] | null
  needsDatabase: boolean
}

const open = defineModel<boolean>('open', {required: true})
const props = defineProps<{app: {id: string; key: string; name: string}; component: Component | null}>()
const qc = useQueryClient()

const blank = () => ({
  key: `${props.app.key}-`,
  name: '',
  repo: '',
  kind: 'service' as 'service' | 'worker',
  defaultPrefix: props.app.key,
  image: '',
  required: true,
  port: '' as string | number,
  healthPath: '',
  volumes: '',
  serverFolders: '',
  migrate: '',
  needsDatabase: false,
})
const form = ref(blank())
watch(open, (o) => {
  if (!o) return
  const c = props.component
  form.value = c
    ? {
        key: c.key,
        name: c.name,
        repo: c.repo,
        kind: c.kind as 'service' | 'worker',
        defaultPrefix: c.defaultPrefix,
        image: c.image ?? '',
        required: c.required,
        port: c.port ?? '',
        healthPath: c.healthPath ?? '',
        volumes: c.volumes.join('\n'),
        serverFolders: c.serverFolders.map((f) => `${f.host} → ${f.path}`).join('\n'),
        migrate: c.migrateCommand?.join(' ') ?? '',
        needsDatabase: c.needsDatabase,
      }
    : blank()
})

const service = computed(() => form.value.kind === 'service')

const save = useMutation({
  mutationFn: async () => {
    const f = form.value
    const run = {
      image: f.image.trim() || null,
      port: service.value && f.port !== '' ? Number(f.port) : null,
      healthPath: service.value ? f.healthPath.trim() || null : null,
      volumes: f.volumes.split('\n').map((v) => v.trim()).filter(Boolean),
      // "server folder → container path" per line ("->" works too).
      serverFolders: f.serverFolders
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const [host, path] = l.split(/\s*(?:→|->)\s*/)
          return {host: (host ?? '').trim(), path: (path ?? '').trim()}
        }),
      // Split on spaces: the command runs without a shell, so arguments can't contain spaces.
      migrateCommand: service.value && f.migrate.trim() ? f.migrate.trim().split(/\s+/) : null,
      needsDatabase: f.needsDatabase,
    }
    if (props.component)
      return trpc.components.update.mutate({id: props.component.id, name: f.name, repo: f.repo, defaultPrefix: f.defaultPrefix, required: f.required, ...run})
    return trpc.components.create.mutate({appId: props.app.id, key: f.key, name: f.name, repo: f.repo, kind: f.kind, defaultPrefix: f.defaultPrefix, required: f.required, ...run})
  },
  onSuccess: () => {
    qc.invalidateQueries({queryKey: ['components.apps']})
    qc.invalidateQueries({queryKey: ['components.list']})
    qc.invalidateQueries({queryKey: ['components.github']})
    open.value = false
  },
})
</script>

<template>
  <Modal
    v-model:open="open"
    :title="component ? `${component.name} (${app.name})` : `New component of ${app.name}`"
    description="How the container runs. Changes apply from its next deploy."
    wide
  >
    <form class="space-y-4" @submit.prevent="save.mutate()">
      <div class="grid grid-cols-2 gap-3">
        <Field label="Name"><Input v-model="form.name" placeholder="Server" /></Field>
        <Field label="Key" hint="Unique across all apps; in container and folder names. Can't change later.">
          <Input v-model="form.key" mono :disabled="!!component" />
        </Field>
        <Field label="Kind">
          <select v-model="form.kind" :disabled="!!component" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm">
            <option value="service">Service (answers HTTP, routed by hostname)</option>
            <option value="worker">Worker (no port, runs once at a time)</option>
          </select>
        </Field>
        <Field label="Repository" hint="owner/name on GitHub"><Input v-model="form.repo" mono placeholder="owner/my-app" /></Field>
        <Field label="Image" hint="Without a tag; deploys pick one of its release tags (X.Y.Z)." class="col-span-2">
          <Input v-model="form.image" mono placeholder="ghcr.io/owner/my-app" />
        </Field>
      </div>

      <div v-if="service" class="grid grid-cols-3 gap-3">
        <Field label="Port" hint="It listens on; PORT is set to it (a free port on site machines)."><Input v-model="form.port" type="number" mono placeholder="4000" /></Field>
        <Field label="Health path" hint="200 once ready; JSON version/commit checked if present."><Input v-model="form.healthPath" mono placeholder="/api/health" /></Field>
        <Field label="Hostname prefix" hint="Web components after the first: <main name>-<prefix>.<base zone>"><Input v-model="form.defaultPrefix" mono /></Field>
        <Field label="Migrate command" hint="Run in a one-off container of the new image before it starts. Empty: none." class="col-span-3">
          <Input v-model="form.migrate" mono placeholder="node src/migrate.js" />
        </Field>
      </div>

      <Field label="Folders kept across deploys" hint="One container path per line, e.g. /app/server/storage. Owned by uid 1000.">
        <textarea v-model="form.volumes" rows="2" class="w-full rounded-md border border-border bg-panel px-3 py-2 font-mono text-sm" />
      </Field>

      <Field
        label="Server folders (read-only)"
        hint="Folders already on the server the container reads, one per line: /srv/fileSharing/scripts → /srv/files/scripts. Only under /srv, /var/www, /mnt or /media. Needs agent 0.36.0."
      >
        <textarea v-model="form.serverFolders" rows="3" class="w-full rounded-md border border-border bg-panel px-3 py-2 font-mono text-sm" placeholder="/srv/fileSharing/scripts → /srv/files/scripts" />
      </Field>

      <div class="space-y-2 text-sm">
        <label class="flex items-center gap-2"><input v-model="form.needsDatabase" type="checkbox" /> Needs the deployment's Postgres database (gets DATABASE_URL)</label>
        <label class="flex items-center gap-2"><input v-model="form.required" type="checkbox" /> Required in every deployment of {{ app.name }}</label>
      </div>

      <p v-if="save.error.value" class="text-sm text-bad">{{ errorMessage(save.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button type="button" variant="ghost" @click="open = false">Cancel</Button>
        <Button type="submit" :loading="save.isPending.value">{{ component ? 'Save' : 'Add component' }}</Button>
      </div>
    </form>
  </Modal>
</template>
