<script setup lang="ts">
import {ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import Modal from '@/components/ui/Modal.vue'
import AppComponentDialog from './AppComponentDialog.vue'

const qc = useQueryClient()
const apps = useQuery({queryKey: ['components.apps'], queryFn: () => trpc.components.apps.query()})
type App = NonNullable<typeof apps.data.value>[number]
type Comp = App['components'][number]

// VEC's components: repository and prefix, edited in place.
const editing = ref<Record<string, {defaultPrefix: string; repo: string}>>({})
const save = useMutation({
  mutationFn: (id: string) => trpc.components.update.mutate({id, ...editing.value[id]!}),
  onSuccess: (_d, id) => {
    delete editing.value[id]
    qc.invalidateQueries({queryKey: ['components.apps']})
  },
})

// Other apps' components: the run settings dialog.
const dialog = ref<{open: boolean; app: App | null; component: Comp | null}>({open: false, app: null, component: null})
const openDialog = (app: App, component: Comp | null) => (dialog.value = {open: true, app, component})

const newApp = ref({open: false, key: '', name: '', notes: ''})
const createApp = useMutation({
  mutationFn: () => trpc.components.createApp.mutate({key: newApp.value.key, name: newApp.value.name, notes: newApp.value.notes || null}),
  onSuccess: () => {
    newApp.value = {open: false, key: '', name: '', notes: ''}
    qc.invalidateQueries({queryKey: ['components.apps']})
  },
})

const kindLabel = (k: string) => ({api: 'API', spa: 'Frontend', service: 'Service', worker: 'Worker'})[k] ?? k
</script>

<template>
  <div class="space-y-4">
    <template v-for="app in apps.data.value" :key="app.id">
      <Card
        v-if="app.vec"
        title="VEC"
        description="The vec-core repos a VEC deployment can include. A new deployment's hostnames are pre-filled as <prefix>.<codename>.<base zone> and can be changed per deployment. Changing a prefix here doesn't rename existing hostnames."
        flush
      >
        <table class="w-full text-sm">
          <thead class="border-b border-border text-left text-xs text-fg-muted">
            <tr>
              <th class="px-4 py-2 font-medium">Component</th>
              <th class="px-4 py-2 font-medium">Kind</th>
              <th class="px-4 py-2 font-medium">Repository</th>
              <th class="px-4 py-2 font-medium">Default prefix</th>
              <th class="w-40 px-4 py-2" />
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in app.components" :key="c.id" class="border-b border-border last:border-0">
              <td class="px-4 py-2">
                <span class="font-medium">{{ c.name }}</span>
                <Badge v-if="c.required" class="ml-2">required</Badge>
              </td>
              <td class="px-4 py-2 text-fg-muted">{{ kindLabel(c.kind) }}</td>
              <template v-if="editing[c.id]">
                <td class="px-4 py-2"><Input v-model="editing[c.id]!.repo" mono /></td>
                <td class="px-4 py-2"><Input v-model="editing[c.id]!.defaultPrefix" mono /></td>
                <td class="space-x-1 px-4 py-2 text-right">
                  <Button size="sm" :loading="save.isPending.value" @click="save.mutate(c.id)">Save</Button>
                  <Button size="sm" variant="ghost" @click="delete editing[c.id]">Cancel</Button>
                </td>
              </template>
              <template v-else>
                <td class="px-4 py-2 font-mono text-xs">{{ c.repo }}</td>
                <td class="px-4 py-2 font-mono text-xs">{{ c.defaultPrefix }}<span class="text-fg-muted">.&lt;codename&gt;.&lt;base zone&gt;</span></td>
                <td class="px-4 py-2 text-right">
                  <Button size="sm" variant="secondary" @click="editing[c.id] = {defaultPrefix: c.defaultPrefix, repo: c.repo}">Edit</Button>
                </td>
              </template>
            </tr>
          </tbody>
        </table>
        <p v-if="save.error.value" class="px-4 pb-3 text-sm text-bad">{{ errorMessage(save.error.value) }}</p>
      </Card>

      <Card
        v-else
        :title="app.name"
        :description="`${app.notes ? app.notes + ' ' : ''}${app.deployments} deployment${app.deployments === 1 ? '' : 's'}. Each component runs as its settings say; changes apply from its next deploy.`"
        flush
      >
        <template #actions>
          <Button size="sm" variant="secondary" @click="openDialog(app, null)">Add component</Button>
        </template>
        <table v-if="app.components.length" class="w-full text-sm">
          <thead class="border-b border-border text-left text-xs text-fg-muted">
            <tr>
              <th class="px-4 py-2 font-medium">Component</th>
              <th class="px-4 py-2 font-medium">Kind</th>
              <th class="px-4 py-2 font-medium">Image</th>
              <th class="px-4 py-2 font-medium">Runs</th>
              <th class="w-24 px-4 py-2" />
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in app.components" :key="c.id" class="border-b border-border align-top last:border-0">
              <td class="px-4 py-2">
                <span class="font-medium">{{ c.name }}</span>
                <Badge v-if="c.required" class="ml-2">required</Badge>
                <div class="font-mono text-xs text-fg-muted">{{ c.key }}</div>
              </td>
              <td class="px-4 py-2 text-fg-muted">{{ kindLabel(c.kind) }}</td>
              <td class="px-4 py-2 font-mono text-xs">{{ c.image ?? '—' }}</td>
              <td class="space-y-0.5 px-4 py-2 text-xs text-fg-muted">
                <div v-if="c.kind === 'service'">
                  port <span class="font-mono text-fg">{{ c.port }}</span>, health <span class="font-mono text-fg">{{ c.healthPath ?? 'connects' }}</span>,
                  <span class="font-mono text-fg">{{ c.defaultPrefix }}</span>.&lt;codename&gt;
                </div>
                <div v-if="c.migrateCommand?.length">migrate: <span class="font-mono text-fg">{{ c.migrateCommand.join(' ') }}</span></div>
                <div v-if="c.volumes.length">keeps <span class="font-mono text-fg">{{ c.volumes.join(', ') }}</span></div>
                <div v-if="c.serverFolders.length">
                  reads <span class="font-mono text-fg">{{ c.serverFolders.map((f) => `${f.host} → ${f.path}`).join(', ') }}</span>
                </div>
                <div v-if="c.needsDatabase">gets DATABASE_URL</div>
              </td>
              <td class="px-4 py-2 text-right">
                <Button size="sm" variant="secondary" @click="openDialog(app, c)">Edit</Button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="px-4 py-3 text-sm text-fg-muted">No components yet.</p>
      </Card>
    </template>

    <div class="flex justify-end">
      <Button variant="secondary" @click="newApp.open = true">New app</Button>
    </div>

    <Modal v-model:open="newApp.open" title="New app" description="Another app to deploy. Add its components after.">
      <form class="space-y-3" @submit.prevent="createApp.mutate()">
        <Field label="Name"><Input v-model="newApp.name" placeholder="Toilet Rentals" /></Field>
        <Field label="Key" hint="Short, lowercase; in database names (<key>_<codename>)."><Input v-model="newApp.key" mono placeholder="ttrl" /></Field>
        <Field label="Notes"><Input v-model="newApp.notes" /></Field>
        <p v-if="createApp.error.value" class="text-sm text-bad">{{ errorMessage(createApp.error.value) }}</p>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" @click="newApp.open = false">Cancel</Button>
          <Button type="submit" :loading="createApp.isPending.value">Create</Button>
        </div>
      </form>
    </Modal>

    <AppComponentDialog v-if="dialog.app" v-model:open="dialog.open" :app="dialog.app" :component="dialog.component" />
  </div>
</template>
