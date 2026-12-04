<script setup lang="ts">
// Settings → Users (only for the user "admin"): who can sign in to this dashboard, adding and removing people, and
// setting a new password for someone who forgot theirs.
import {computed, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {KeyRound, Plus, Trash2} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import Modal from '@/components/ui/Modal.vue'

const qc = useQueryClient()
const me = useQuery({queryKey: ['me'], queryFn: () => trpc.me.query()})
const users = useQuery({queryKey: ['users.list'], queryFn: () => trpc.users.list.query()})
const refresh = () => qc.invalidateQueries({queryKey: ['users.list']})
const USERNAME = /^[a-z0-9_.]{3,30}$/

// ---- add
const adding = ref(false)
const form = ref({username: '', name: '', password: '', repeat: ''})
const formError = ref<string | null>(null)
function openAdd() {
  form.value = {username: '', name: '', password: '', repeat: ''}
  formError.value = null
  create.reset()
  adding.value = true
}
const create = useMutation({
  mutationFn: () => trpc.users.create.mutate({username: form.value.username.trim().toLowerCase(), name: form.value.name.trim() || undefined, password: form.value.password}),
  onSuccess: () => {
    adding.value = false
    void refresh()
  },
})
function submitAdd() {
  formError.value = null
  if (!USERNAME.test(form.value.username.trim().toLowerCase())) return void (formError.value = 'Use 3 to 30 characters: letters, digits, dots and underscores.')
  if (form.value.password.length < 8) return void (formError.value = 'Use at least 8 characters for the password.')
  if (form.value.password !== form.value.repeat) return void (formError.value = "The passwords don't match.")
  create.mutate()
}

// ---- set password
type Row = {id: string; username: string | null; name: string}
const pwFor = ref<Row | null>(null)
const pw = ref({password: '', repeat: ''})
const pwError = ref<string | null>(null)
const pwDone = ref<string | null>(null)
function openPassword(u: Row) {
  pw.value = {password: '', repeat: ''}
  pwError.value = null
  setPw.reset()
  pwFor.value = u
}
const setPw = useMutation({
  mutationFn: () => trpc.users.setPassword.mutate({id: pwFor.value!.id, password: pw.value.password}),
  onSuccess: () => {
    pwDone.value = `New password set for ${pwFor.value?.username}. They were signed out everywhere.`
    pwFor.value = null
    void refresh()
  },
})
function submitPassword() {
  pwError.value = null
  if (pw.value.password.length < 8) return void (pwError.value = 'Use at least 8 characters.')
  if (pw.value.password !== pw.value.repeat) return void (pwError.value = "The passwords don't match.")
  setPw.mutate()
}
const pwOpen = computed({get: () => !!pwFor.value, set: (v) => void (v || (pwFor.value = null))})

// ---- delete
const remove = useMutation({mutationFn: (id: string) => trpc.users.remove.mutate({id}), onSuccess: () => void refresh()})
function confirmRemove(u: Row) {
  if (confirm(`Delete ${u.username}? They're signed out at once and can't sign in again. Their past actions stay in the audit log.`)) remove.mutate(u.id)
}
</script>

<template>
  <Card title="Users" description="Who can sign in to this dashboard. Everyone can do everything except manage users, which only admin can.">
    <template #actions>
      <Button size="sm" @click="openAdd"><Plus class="size-4" />Add user</Button>
    </template>

    <p v-if="users.error.value" class="text-sm text-bad">{{ errorMessage(users.error.value) }}</p>
    <p v-else-if="!users.data.value" class="text-sm text-fg-muted">Loading…</p>
    <table v-else class="w-full text-sm">
      <thead class="border-b border-border text-left text-xs text-fg-muted">
        <tr>
          <th class="py-2 pr-3 font-medium">Username</th>
          <th class="py-2 pr-3 font-medium">Name</th>
          <th class="py-2 pr-3 font-medium">Sign-in</th>
          <th class="py-2 pr-3 font-medium">Last active</th>
          <th class="py-2" />
        </tr>
      </thead>
      <tbody>
        <tr v-for="u in users.data.value" :key="u.id" class="border-b border-border last:border-0">
          <td class="py-2 pr-3 font-medium">
            {{ u.username }}
            <Badge v-if="u.id === me.data.value?.id" class="ml-1">you</Badge>
          </td>
          <td class="py-2 pr-3">{{ u.name }}</td>
          <td class="py-2 pr-3">
            <Badge v-if="u.passkeys" tone="ok" class="mr-1">passkey</Badge>
            <Badge v-if="u.twoFactorEnabled" tone="ok" class="mr-1">authenticator</Badge>
            <Badge v-if="!u.passkeys && !u.twoFactorEnabled" tone="warn">password only</Badge>
          </td>
          <td class="py-2 pr-3 text-fg-muted">{{ ago(u.lastActive) }}</td>
          <td class="whitespace-nowrap py-2 text-right">
            <template v-if="u.id !== me.data.value?.id">
              <Button size="icon" variant="ghost" aria-label="Set password" title="Set a new password" @click="openPassword(u)"><KeyRound class="size-4" /></Button>
              <Button v-if="u.username !== 'admin'" size="icon" variant="ghost" aria-label="Delete" title="Delete this user" :disabled="remove.isPending.value" @click="confirmRemove(u)">
                <Trash2 class="size-4" />
              </Button>
            </template>
            <RouterLink v-else :to="{name: 'settings', params: {tab: 'security'}}" class="text-xs text-fg-muted hover:underline">your password →</RouterLink>
          </td>
        </tr>
      </tbody>
    </table>
    <p v-if="pwDone" class="mt-3 text-sm text-ok">{{ pwDone }}</p>
    <p v-if="remove.error.value" class="mt-3 text-sm text-bad">{{ errorMessage(remove.error.value) }}</p>
  </Card>

  <Modal v-model:open="adding" title="Add a user">
    <form class="space-y-4" @submit.prevent="submitAdd">
      <Field label="Username" hint="What they sign in with. Letters, digits, dots and underscores.">
        <Input v-model="form.username" mono autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="jsmith" />
      </Field>
      <Field label="Name" hint="Optional. Shown next to the username."><Input v-model="form.name" placeholder="Jane Smith" /></Field>
      <Field label="Password" hint="At least 8 characters. Give it to them; they can change it under Settings → Security.">
        <Input v-model="form.password" type="password" autocomplete="new-password" />
      </Field>
      <Field label="Repeat password"><Input v-model="form.repeat" type="password" autocomplete="new-password" /></Field>
      <p v-if="formError || create.error.value" class="text-sm text-bad">{{ formError ?? errorMessage(create.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="adding = false">Cancel</Button>
        <Button type="submit" :loading="create.isPending.value">Add user</Button>
      </div>
    </form>
  </Modal>

  <Modal v-model:open="pwOpen" :title="`New password for ${pwFor?.username ?? ''}`">
    <form class="space-y-4" @submit.prevent="submitPassword">
      <Field label="New password" hint="At least 8 characters. They're signed out everywhere and sign in again with this one.">
        <Input v-model="pw.password" type="password" autocomplete="new-password" />
      </Field>
      <Field label="Repeat new password"><Input v-model="pw.repeat" type="password" autocomplete="new-password" /></Field>
      <p v-if="pwError || setPw.error.value" class="text-sm text-bad">{{ pwError ?? errorMessage(setPw.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="pwFor = null">Cancel</Button>
        <Button type="submit" :loading="setPw.isPending.value">Set password</Button>
      </div>
    </form>
  </Modal>
</template>
