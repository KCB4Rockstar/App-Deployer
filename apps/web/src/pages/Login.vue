<script setup lang="ts">
import {ref} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {KeyRound} from 'lucide-vue-next'
import {authClient} from '@/lib/auth'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'

const route = useRoute()
const router = useRouter()
const username = ref('')
const password = ref('')
const code = ref('')
const step = ref<'password' | 'totp'>('password')
const error = ref<string | null>(null)
const busy = ref(false)

const done = () => router.replace(typeof route.query.next === 'string' ? route.query.next : '/')

async function run(fn: () => Promise<void>) {
  error.value = null
  busy.value = true
  try {
    await fn()
  } finally {
    busy.value = false
  }
}

const signIn = () =>
  run(async () => {
    const {data, error: e} = await authClient.signIn.username({username: username.value.trim().toLowerCase(), password: password.value})
    if (e) return void (error.value = e.message ?? 'Sign-in failed')
    if (data && 'twoFactorRedirect' in data && data.twoFactorRedirect) step.value = 'totp'
    else done()
  })

const verify = () =>
  run(async () => {
    const {error: e} = await authClient.twoFactor.verifyTotp({code: code.value.replace(/\s/g, '')})
    if (e) error.value = e.message ?? 'Invalid code'
    else done()
  })

const withPasskey = () =>
  run(async () => {
    const res = await authClient.signIn.passkey()
    if (res?.error) error.value = res.error.message ?? 'Passkey sign-in failed'
    else done()
  })
</script>

<template>
  <div class="flex min-h-screen items-center justify-center p-6">
    <div class="w-full max-w-sm">
      <div class="mb-6 flex items-center gap-2">
        <img src="/favicon.svg" alt="" class="size-7" />
        <span class="text-lg font-semibold">App Deployer</span>
      </div>
      <div class="rounded-lg border border-border bg-panel p-5">
        <form v-if="step === 'password'" class="space-y-4" @submit.prevent="signIn">
          <Field label="Username"><Input v-model="username" autocomplete="username webauthn" autocapitalize="none" spellcheck="false" /></Field>
          <Field label="Password"><Input v-model="password" type="password" autocomplete="current-password" /></Field>
          <p v-if="error" class="text-sm text-bad">{{ error }}</p>
          <Button type="submit" class="w-full" :loading="busy">Sign in</Button>
          <div class="flex items-center gap-3 text-xs text-fg-muted">
            <span class="h-px flex-1 bg-border" />or<span class="h-px flex-1 bg-border" />
          </div>
          <Button variant="secondary" class="w-full" :loading="busy" @click="withPasskey">
            <KeyRound class="size-4" />Sign in with a passkey
          </Button>
        </form>
        <form v-else class="space-y-4" @submit.prevent="verify">
          <Field label="Authenticator code" hint="The 6-digit code from your authenticator app.">
            <Input v-model="code" autocomplete="one-time-code" mono placeholder="123 456" />
          </Field>
          <p v-if="error" class="text-sm text-bad">{{ error }}</p>
          <Button type="submit" class="w-full" :loading="busy">Verify</Button>
        </form>
      </div>
      <p class="mt-4 text-center text-xs text-fg-muted">Accounts are created by the admin user, under Settings → Users.</p>
    </div>
  </div>
</template>
