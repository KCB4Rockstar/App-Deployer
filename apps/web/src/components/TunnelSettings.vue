<script setup lang="ts">
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'

// The frp tunnel local servers publish through (Settings → Hosting). The token is shared by every local server and is never shown again.
const qc = useQueryClient()
const settings = useQuery({queryKey: ['tunnels.settings'], queryFn: () => trpc.tunnels.settings.query()})
const tf = ref({server: '', serverPort: '', domain: '', token: ''})
const tokenPlaceholder = computed(() => (settings.data.value?.tokenSet ? '(unchanged)' : ''))
const tokenLabel = computed(() => (settings.data.value?.tokenSet ? 'Token (set, type a new one to replace it)' : 'Token'))
watch(
  () => settings.data.value,
  (t) => {
    if (t) tf.value = {server: t.server, serverPort: String(t.serverPort), domain: t.domain, token: ''}
  },
  {immediate: true},
)
const save = useMutation({
  mutationFn: () =>
    trpc.tunnels.saveSettings.mutate({
      server: tf.value.server.trim() || undefined,
      serverPort: Number(tf.value.serverPort) || undefined,
      domain: tf.value.domain.trim() || undefined,
      ...(tf.value.token.trim() ? {token: tf.value.token.trim()} : {}),
    }),
  onSuccess: () => {
    tf.value.token = ''
    void qc.invalidateQueries({queryKey: ['tunnels.settings']})
  },
})

</script>

<template>
<Card
  title="Tunnel"
  description="Local servers publish through your own frp server (frps), as <name>.<domain> for the front end and <name>api.<domain> for the API. Changes reach each local server the next time its tunnel is applied."
>
  <form v-if="settings.data.value" class="grid max-w-xl gap-3" @submit.prevent="save.mutate()">
    <div class="grid grid-cols-[1fr_7rem] gap-3">
      <Field label="Tunnel server"><Input v-model="tf.server" mono placeholder="frps.example.com" /></Field>
      <Field label="Port"><Input v-model="tf.serverPort" mono /></Field>
    </div>
    <Field label="Public domain" hint="frps's subdomain host: names are published as <name>.<domain>."><Input v-model="tf.domain" mono placeholder="tunnel.example.com" /></Field>
    <Field :label="tokenLabel" hint="The frps auth token. Kept encrypted and never shown again.">
      <Input v-model="tf.token" type="password" mono autocomplete="new-password" :placeholder="tokenPlaceholder" />
    </Field>
    <div class="flex items-center gap-3">
      <Button type="submit" size="sm" :loading="save.isPending.value">Save</Button>
      <Badge v-if="settings.data.value.tokenSet" tone="ok">token set</Badge>
      <Badge v-else tone="warn">no token yet</Badge>
      <Badge v-if="!settings.data.value.server || !settings.data.value.domain" tone="warn">server and domain not set</Badge>
      <span class="text-xs text-fg-muted">frpc {{ settings.data.value.frpVersion }} · agents {{ settings.data.value.agentSince }}+</span>
    </div>
    <p v-if="save.error.value" class="text-sm text-bad">{{ errorMessage(save.error.value) }}</p>
  </form>
</Card>
</template>
