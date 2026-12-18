<script setup lang="ts">
import {ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import QRCode from 'qrcode'
import {KeyRound, Plus} from 'lucide-vue-next'
import {authClient} from '@/lib/auth'
import {trpc} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import Modal from '@/components/ui/Modal.vue'
import CopyBlock from '@/components/ui/CopyBlock.vue'

const qc = useQueryClient()
const me = useQuery({queryKey: ['me'], queryFn: () => trpc.me.query()})

/** Better Auth returns {data, error}; turn the error into a throw so useMutation shows it. */
async function unwrap<T>(p: Promise<{data: T | null; error: {message?: string} | null}>): Promise<T> {
  const {data, error} = await p
  if (error) throw new Error(error.message ?? 'Request failed')
  return data as T
}

// ---- password
const pw = ref({current: '', next: '', repeat: ''})
const pwError = ref<string | null>(null)
const pwSaved = ref(false)
const changePassword = useMutation({
  mutationFn: () =>
    unwrap(
      authClient.changePassword({
        currentPassword: pw.value.current,
        newPassword: pw.value.next,
        revokeOtherSessions: true, // anyone signed in elsewhere with the old password is signed out
      }),
    ),
  onSuccess: () => {
    pw.value = {current: '', next: '', repeat: ''}
    pwSaved.value = true
  },
})
function submitPassword() {
  pwError.value = null
  pwSaved.value = false
  if (pw.value.next.length < 8) return void (pwError.value = 'Use at least 8 characters.')
  if (pw.value.next !== pw.value.repeat) return void (pwError.value = "The new passwords don't match.")
  changePassword.mutate()
}

// ---- passkeys
const passkeys = useQuery({queryKey: ['passkeys'], queryFn: () => unwrap(authClient.passkey.listUserPasskeys())})
const addPasskey = useMutation({
  mutationFn: async () => {
    const res = await authClient.passkey.addPasskey({name: navigator.platform || 'Passkey'})
    if (res?.error) throw new Error(res.error.message ?? 'Could not add passkey')
  },
  onSuccess: () => {
    qc.invalidateQueries({queryKey: ['passkeys']})
    qc.invalidateQueries({queryKey: ['me']})
  },
})
const deletePasskey = useMutation({
  mutationFn: (id: string) => unwrap(authClient.passkey.deletePasskey({id})),
  onSuccess: () => {
    qc.invalidateQueries({queryKey: ['passkeys']})
    qc.invalidateQueries({queryKey: ['me']})
  },
})

// ---- authenticator app (TOTP): password → scan QR → confirm a code → enabled
const totpStep = ref<'closed' | 'password' | 'scan'>('closed')
const password = ref('')
const code = ref('')
const qr = ref('')
const uri = ref('')
const backupCodes = ref<string[]>([])
const startTotp = useMutation({
  mutationFn: () => unwrap(authClient.twoFactor.enable({password: password.value})),
  onSuccess: async (d) => {
    if (d.method !== 'totp') throw new Error('Unexpected two-factor method')
    uri.value = d.totpURI
    backupCodes.value = d.backupCodes
    qr.value = await QRCode.toDataURL(d.totpURI, {margin: 1, width: 200})
    totpStep.value = 'scan'
  },
})
const confirmTotp = useMutation({
  mutationFn: () => unwrap(authClient.twoFactor.verifyTotp({code: code.value.replace(/\s/g, '')})),
  onSuccess: () => {
    totpStep.value = 'closed'
    qc.invalidateQueries({queryKey: ['me']})
  },
})
const disableTotp = useMutation({
  mutationFn: () => unwrap(authClient.twoFactor.disable({password: password.value})),
  onSuccess: () => {
    totpStep.value = 'closed'
    qc.invalidateQueries({queryKey: ['me']})
  },
})
function openTotp() {
  password.value = ''
  code.value = ''
  startTotp.reset()
  confirmTotp.reset()
  disableTotp.reset()
  totpStep.value = 'password'
}
</script>

<template>
  <div class="max-w-3xl space-y-6">
    <Card title="Password" description="Changing it signs you out everywhere else.">
      <form class="grid max-w-md gap-3" @submit.prevent="submitPassword">
        <Field label="Current password"><Input v-model="pw.current" type="password" autocomplete="current-password" /></Field>
        <Field label="New password" hint="At least 8 characters."><Input v-model="pw.next" type="password" autocomplete="new-password" /></Field>
        <Field label="Repeat new password"><Input v-model="pw.repeat" type="password" autocomplete="new-password" /></Field>
        <p v-if="pwError || changePassword.error.value" class="text-sm text-bad">{{ pwError ?? changePassword.error.value?.message }}</p>
        <p v-else-if="pwSaved" class="text-sm text-ok">Password changed.</p>
        <div><Button type="submit" :loading="changePassword.isPending.value">Change password</Button></div>
      </form>
    </Card>

    <Card title="Passkeys" description="Sign in with Touch ID, Windows Hello or a security key. This dashboard holds credentials for every deployment, so use one.">
      <template #actions><Button size="sm" :loading="addPasskey.isPending.value" @click="addPasskey.mutate()"><Plus class="size-4" />Add passkey</Button></template>
      <p v-if="addPasskey.error.value" class="mb-2 text-sm text-bad">{{ addPasskey.error.value.message }}</p>
      <p v-if="!passkeys.data.value?.length" class="text-sm text-fg-muted">No passkeys yet.</p>
      <ul v-else class="divide-y divide-border">
        <li v-for="p in passkeys.data.value" :key="p.id" class="flex items-center gap-3 py-2">
          <KeyRound class="size-4 text-fg-muted" />
          <span class="text-sm">{{ p.name ?? 'Passkey' }}</span>
          <span class="text-xs text-fg-muted">added {{ ago(p.createdAt) }}</span>
          <Button size="sm" variant="ghost" class="ml-auto" @click="deletePasskey.mutate(p.id)">Remove</Button>
        </li>
      </ul>
    </Card>

    <Card title="Authenticator app" description="A 6-digit code asked after your password.">
      <template #actions>
        <Badge v-if="me.data.value?.twoFactorEnabled" tone="ok">on</Badge>
        <Button size="sm" variant="secondary" @click="openTotp">{{ me.data.value?.twoFactorEnabled ? 'Turn off' : 'Set up' }}</Button>
      </template>
      <p class="text-sm text-fg-muted">
        {{ me.data.value?.twoFactorEnabled ? 'Codes are required at sign-in.' : 'Not set up.' }}
      </p>
    </Card>
  </div>

  <Modal :open="totpStep !== 'closed'" :title="me.data.value?.twoFactorEnabled ? 'Turn off the authenticator app' : 'Set up an authenticator app'" @update:open="(v) => !v && (totpStep = 'closed')">
    <form v-if="totpStep === 'password'" class="space-y-4" @submit.prevent="me.data.value?.twoFactorEnabled ? disableTotp.mutate() : startTotp.mutate()">
      <Field label="Confirm your password"><Input v-model="password" type="password" autocomplete="current-password" /></Field>
      <p v-if="startTotp.error.value || disableTotp.error.value" class="text-sm text-bad">{{ (startTotp.error.value ?? disableTotp.error.value)?.message }}</p>
      <div class="flex justify-end">
        <Button type="submit" :variant="me.data.value?.twoFactorEnabled ? 'danger' : 'primary'" :loading="startTotp.isPending.value || disableTotp.isPending.value">Continue</Button>
      </div>
    </form>
    <form v-else-if="totpStep === 'scan'" class="space-y-4" @submit.prevent="confirmTotp.mutate()">
      <p class="text-sm">Scan this with your authenticator app, then enter the code it shows.</p>
      <img :src="qr" alt="Authenticator QR code" class="mx-auto rounded bg-white p-2" />
      <details class="text-xs text-fg-muted"><summary class="cursor-pointer">Can't scan? Show the setup key</summary><CopyBlock :text="uri" class="mt-2" /></details>
      <div>
        <p class="mb-1.5 text-xs font-medium text-fg-muted">Backup codes. Store them somewhere safe; each works once.</p>
        <CopyBlock :text="backupCodes.join('\n')" />
      </div>
      <Field label="Code"><Input v-model="code" mono autocomplete="one-time-code" /></Field>
      <p v-if="confirmTotp.error.value" class="text-sm text-bad">{{ confirmTotp.error.value.message }}</p>
      <div class="flex justify-end"><Button type="submit" :loading="confirmTotp.isPending.value">Turn on</Button></div>
    </form>
  </Modal>
</template>
