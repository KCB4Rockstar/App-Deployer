<script setup lang="ts">
// GHCR pull credentials, the backup bucket, and the environment values every deployment shares.
import {computed, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Eye, EyeOff, Lock} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import BackupSettings from '@/components/BackupSettings.vue'
import SettingValueInput from '@/components/SettingValueInput.vue'
import {isRegionKey} from '@/lib/region'

const qc = useQueryClient()
const q = useQuery({queryKey: ['deploySettings.get'], queryFn: () => trpc.deploySettings.get.query()})

// ---- release notes (GitHub token that can read the repos)
const ghToken = ref('')
const editingGh = ref(false)
const setGh = useMutation({
  mutationFn: (token: string | null) => trpc.deploySettings.setGithubToken.mutate({token}),
  onSuccess: () => {
    ghToken.value = ''
    editingGh.value = false
    void qc.invalidateQueries({queryKey: ['deploySettings.get']})
    void qc.invalidateQueries({queryKey: ['deploySettings.changes']})
  },
})
const refresh = () => qc.invalidateQueries({queryKey: ['deploySettings.get']})

// ---- registry
const regUser = ref('')
const regToken = ref('')
const editingRegistry = ref(false)
const setRegistry = useMutation({
  mutationFn: () => trpc.deploySettings.setRegistry.mutate({username: regUser.value.trim(), token: regToken.value.trim()}),
  onSuccess: () => {
    regToken.value = ''
    editingRegistry.value = false
    refresh()
    qc.invalidateQueries({queryKey: ['deploySettings.versions']})
  },
})
const versions = useQuery({
  queryKey: ['deploySettings.versions', 'backend'],
  queryFn: () => trpc.deploySettings.versions.query({component: 'backend'}),
  enabled: computed(() => !!q.data.value?.registry.hasToken),
})

// ---- shared values
const editing = ref<{key: string; value: string; secret: boolean; isNew: boolean} | null>(null)
const revealed = ref<Record<string, string>>({})
const save = useMutation({
  mutationFn: () =>
    trpc.deploySettings.setShared.mutate({
      key: editing.value!.key.trim(),
      value: editing.value!.value,
      secret: isRegionKey(editing.value!.key) ? false : editing.value!.secret,
    }),
  onSuccess: () => {
    delete revealed.value[editing.value!.key]
    editing.value = null
    refresh()
  },
})
const remove = useMutation({
  mutationFn: (key: string) => trpc.deploySettings.removeShared.mutate({key}),
  onSuccess: refresh,
})
const reveal = useMutation({
  mutationFn: (key: string) => trpc.deploySettings.revealShared.mutate({key}),
  onSuccess: (r, key) => (revealed.value[key] = r.value),
})
function toggleReveal(key: string) {
  if (revealed.value[key] !== undefined) delete revealed.value[key]
  else reveal.mutate(key)
}
function edit(row: {key: string; secret: boolean; value: string | null}) {
  editing.value = {key: row.key, value: row.value ?? '', secret: row.secret, isNew: false}
}
</script>

<template>
  <div class="space-y-6">
    <Card
      title="Image registry"
      description="App images are packages on GHCR (ghcr.io/<your GitHub user>/<image>). Use a GitHub classic personal access token with only the read:packages scope. Servers use it for each pull and don't keep it."
    >
      <template v-if="q.data.value">
        <div v-if="q.data.value.registry.hasToken && !editingRegistry" class="flex flex-wrap items-center gap-3 text-sm">
          <Badge tone="ok"><Lock class="size-3" />token saved</Badge>
          <span>GitHub user <span class="font-mono">{{ q.data.value.registry.username }}</span></span>
          <span class="text-xs text-fg-muted">updated {{ ago(q.data.value.registry.updatedAt) }}</span>
          <Button size="sm" variant="secondary" class="ml-auto" @click="(editingRegistry = true), (regUser = q.data.value.registry.username ?? '')">Replace</Button>
        </div>
        <form v-else class="grid max-w-xl gap-3" @submit.prevent="setRegistry.mutate()">
          <Field label="GitHub username"><Input v-model="regUser" autocomplete="off" /></Field>
          <Field label="Token (read:packages)" hint="Checked against GHCR before it's saved, then stored encrypted.">
            <Input v-model="regToken" type="password" autocomplete="new-password" mono />
          </Field>
          <div class="flex gap-2">
            <Button type="submit" :loading="setRegistry.isPending.value" :disabled="!regUser || !regToken">Check and save</Button>
            <Button v-if="editingRegistry" variant="ghost" @click="editingRegistry = false">Cancel</Button>
          </div>
          <p v-if="setRegistry.error.value" class="text-sm text-bad">{{ errorMessage(setRegistry.error.value) }}</p>
        </form>
        <p v-if="versions.data.value" class="mt-3 text-xs text-fg-muted">
          <template v-if="versions.data.value.error"><span class="text-bad">{{ versions.data.value.error }}</span></template>
          <template v-else>Backend versions available: {{ versions.data.value.versions.slice(0, 8).join(', ') || 'none yet' }}</template>
        </p>
      </template>
    </Card>

    <Card
      title="GitHub token"
      description="Optional. A GitHub token for the component repos. With read-only Contents access it lists the commits between two versions before a deploy or rollback. The Releases page also needs Contents: read and write, to tag the release and publish its notes, and Actions: read, to show the image builds."
    >
      <template v-if="q.data.value">
        <div v-if="q.data.value.releaseNotes.hasToken && !editingGh" class="flex flex-wrap items-center gap-3 text-sm">
          <Badge tone="ok"><Lock class="size-3" />token saved</Badge>
          <span class="text-xs text-fg-muted">updated {{ ago(q.data.value.releaseNotes.updatedAt) }}</span>
          <Button size="sm" variant="secondary" class="ml-auto" @click="editingGh = true">Replace</Button>
          <Button size="sm" variant="ghost" :loading="setGh.isPending.value" @click="setGh.mutate(null)">Remove</Button>
        </div>
        <form v-else class="grid max-w-xl gap-3" @submit.prevent="setGh.mutate(ghToken.trim())">
          <Field label="GitHub token (fine-grained, your app repos)" hint="Checked against one of your component repos before it's saved, then stored encrypted.">
            <Input v-model="ghToken" type="password" autocomplete="new-password" mono />
          </Field>
          <div class="flex gap-2">
            <Button type="submit" :loading="setGh.isPending.value" :disabled="!ghToken.trim()">Check and save</Button>
            <Button v-if="editingGh" variant="ghost" @click="editingGh = false">Cancel</Button>
          </div>
        </form>
        <p v-if="setGh.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(setGh.error.value) }}</p>
      </template>
    </Card>

    <BackupSettings />

    <Card
      title="Shared environment"
      description="Added to every backend's environment. A deployment can override a value on its own page. Changes apply at each deployment's next deploy or restart."
      flush
    >
      <template #actions>
        <Button size="sm" variant="secondary" @click="editing = {key: '', value: '', secret: true, isNew: true}">Add value</Button>
      </template>
      <table class="w-full text-sm">
        <tbody>
          <tr v-if="editing?.isNew" class="border-b border-border">
            <td class="px-4 py-2"><Input v-model="editing.key" placeholder="KEY_NAME" mono /></td>
            <td class="px-4 py-2"><SettingValueInput v-model="editing.value" :setting-key="editing.key" :secret="editing.secret" /></td>
            <td class="space-x-1 px-4 py-2 text-right whitespace-nowrap">
              <label v-if="!isRegionKey(editing.key)" class="mr-2 text-xs"><input v-model="editing.secret" type="checkbox" class="mr-1" />secret</label>
              <Button size="sm" :loading="save.isPending.value" :disabled="!editing.key" @click="save.mutate()">Save</Button>
              <Button size="sm" variant="ghost" @click="editing = null">Cancel</Button>
            </td>
          </tr>
          <tr v-for="row in q.data.value?.shared" :key="row.key" class="border-b border-border align-top last:border-0">
            <td class="w-72 px-4 py-2.5">
              <div class="font-mono text-xs font-medium">{{ row.key }}</div>
              <div v-if="row.about" class="mt-0.5 text-xs text-fg-muted">{{ row.about }}</div>
            </td>
            <template v-if="editing && !editing.isNew && editing.key === row.key">
              <td class="px-4 py-2"><SettingValueInput v-model="editing.value" :setting-key="editing.key" :secret="editing.secret" /></td>
              <td class="space-x-1 px-4 py-2 text-right whitespace-nowrap">
                <label v-if="!isRegionKey(editing.key)" class="mr-2 text-xs"><input v-model="editing.secret" type="checkbox" class="mr-1" />secret</label>
                <Button size="sm" :loading="save.isPending.value" @click="save.mutate()">Save</Button>
                <Button size="sm" variant="ghost" @click="editing = null">Cancel</Button>
              </td>
            </template>
            <template v-else>
              <td class="px-4 py-2.5 font-mono text-xs break-all">
                <Badge v-if="!row.set" tone="warn">not set</Badge>
                <template v-else-if="!row.secret">{{ row.value }}</template>
                <template v-else-if="revealed[row.key] !== undefined">{{ revealed[row.key] }}</template>
                <span v-else class="text-fg-muted">••••••••</span>
              </td>
              <td class="space-x-1 px-4 py-2 text-right whitespace-nowrap">
                <Button
                  v-if="row.set && row.secret"
                  size="icon"
                  variant="ghost"
                  :title="revealed[row.key] !== undefined ? 'Hide' : 'Show (recorded in the audit log)'"
                  @click="toggleReveal(row.key)"
                >
                  <EyeOff v-if="revealed[row.key] !== undefined" class="size-4" /><Eye v-else class="size-4" />
                </Button>
                <Button size="sm" variant="secondary" @click="edit(row)">{{ row.set ? 'Change' : 'Set' }}</Button>
                <Button v-if="row.set && !row.known" size="sm" variant="ghost" @click="remove.mutate(row.key)">Remove</Button>
              </td>
            </template>
          </tr>
        </tbody>
      </table>
      <p v-if="save.error.value || reveal.error.value" class="px-4 pb-3 text-sm text-bad">
        {{ errorMessage(save.error.value ?? reveal.error.value) }}
      </p>
    </Card>
  </div>
</template>
