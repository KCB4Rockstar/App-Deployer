<script setup lang="ts">
// GHCR pull credentials, the GitHub token for releases, and the backup bucket. Each deployment's own values are on
// its page.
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

  </div>
</template>
