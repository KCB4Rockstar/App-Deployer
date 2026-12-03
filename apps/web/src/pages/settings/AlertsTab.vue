<script setup lang="ts">
// Settings → Alerts: where alerts go (Discord, Telegram, email), which ones are on, and the recent ones.
import {computed, reactive, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {RouterLink} from 'vue-router'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'

const qc = useQueryClient()
const q = useQuery({queryKey: ['alerts.settings'], queryFn: () => trpc.alerts.settings.query()})
/** The loaded settings; the template only renders once they're there. */
const st = computed(() => q.data.value!)
const list = useQuery({queryKey: ['alerts.list'], queryFn: () => trpc.alerts.list.query(), refetchInterval: 30_000})

// Secrets are never sent back: their fields start empty, and an empty field keeps the stored value.
const form = reactive({
  enabled: false,
  diskPercent: 85,
  rules: {clientDown: true, disk: true, serverOffline: true, taskFailed: true},
  discordWebhook: '',
  telegramToken: '',
  telegramChatId: '',
  smtpHost: '',
  smtpPort: 587,
  smtpUser: '',
  smtpPass: '',
  emailFrom: '',
  emailTo: '',
})
const clear = reactive({discordWebhook: false, telegramToken: false, smtpPass: false})
watch(
  () => q.data.value,
  (s) => {
    if (!s) return
    Object.assign(form, {
      enabled: s.enabled,
      diskPercent: s.diskPercent,
      rules: {...s.rules},
      discordWebhook: '',
      telegramToken: '',
      telegramChatId: s.telegramChatId ?? '',
      smtpHost: s.smtpHost ?? '',
      smtpPort: s.smtpPort,
      smtpUser: s.smtpUser ?? '',
      smtpPass: '',
      emailFrom: s.emailFrom ?? '',
      emailTo: s.emailTo ?? '',
    })
    Object.assign(clear, {discordWebhook: false, telegramToken: false, smtpPass: false})
  },
  {immediate: true},
)
const secret = (k: 'discordWebhook' | 'telegramToken' | 'smtpPass') => (clear[k] ? '' : form[k] || undefined)

const saved = ref(false)
const save = useMutation({
  mutationFn: () =>
    trpc.alerts.save.mutate({
      enabled: form.enabled,
      diskPercent: form.diskPercent,
      rules: form.rules,
      discordWebhook: secret('discordWebhook'),
      telegramToken: secret('telegramToken'),
      telegramChatId: form.telegramChatId,
      smtpHost: form.smtpHost,
      smtpPort: form.smtpPort,
      smtpUser: form.smtpUser,
      smtpPass: secret('smtpPass'),
      emailFrom: form.emailFrom,
      emailTo: form.emailTo,
    }),
  onSuccess: () => {
    saved.value = true
    setTimeout(() => (saved.value = false), 2500)
    qc.invalidateQueries({queryKey: ['alerts.settings']})
  },
})
const test = useMutation({mutationFn: () => trpc.alerts.test.mutate(), onSettled: () => qc.invalidateQueries({queryKey: ['alerts.list']})})
const anyChannel = computed(() => Object.values(q.data.value?.channels ?? {}).some(Boolean))

const RULES = [
  {key: 'clientDown', label: "A client stops answering", hint: 'Checked every minute; raised after 3 misses in a row. Skipped while it is being deployed or migrated.'},
  {key: 'disk', label: 'A disk fills up', hint: 'Raised after 2 checks over the limit below.'},
  {key: 'serverOffline', label: "A server's agent goes offline", hint: 'Raised after 5 minutes without hearing from it.'},
  {key: 'taskFailed', label: 'A task fails', hint: 'A deploy, backup, setup or other task on a server ends in failure.'},
] as const
const KIND: Record<string, string> = {client_down: 'Client down', disk: 'Disk', server_offline: 'Offline', task_failed: 'Task failed', test: 'Test'}
</script>

<template>
  <div v-if="q.data.value" class="space-y-6">
    <Card title="Alerts" description="Sent to every channel set up below. A problem that lasts is sent when it starts and again when it clears.">
      <form class="space-y-5 text-sm" @submit.prevent="save.mutate()">
        <label class="flex items-center gap-2 font-medium">
          <input v-model="form.enabled" type="checkbox" />Send alerts
          <Badge v-if="st.enabled && !anyChannel" tone="warn">no channel set up yet</Badge>
        </label>
        <div class="space-y-2">
          <label v-for="r in RULES" :key="r.key" class="flex items-start gap-2">
            <input v-model="form.rules[r.key]" type="checkbox" class="mt-1" :disabled="!form.enabled" />
            <span>{{ r.label }}<span class="block text-xs text-fg-muted">{{ r.hint }}</span></span>
          </label>
          <Field label="Disk alert at (% used)">
            <div class="w-24"><Input v-model.number="form.diskPercent" type="number" min="50" max="99" :disabled="!form.enabled || !form.rules.disk" /></div>
          </Field>
        </div>

        <div class="grid gap-5 md:grid-cols-3">
          <div class="space-y-3">
            <p class="font-medium">Discord <Badge v-if="st.channels.discord" tone="ok">set</Badge></p>
            <Field label="Webhook URL" hint="Channel settings → Integrations → Webhooks → Copy URL">
              <Input v-model="form.discordWebhook" :placeholder="st.discordWebhookSet ? 'saved; type to replace' : 'https://discord.com/api/webhooks/…'" mono />
            </Field>
            <label v-if="st.discordWebhookSet" class="flex items-center gap-2 text-xs"><input v-model="clear.discordWebhook" type="checkbox" />Remove</label>
          </div>
          <div class="space-y-3">
            <p class="font-medium">Telegram <Badge v-if="st.channels.telegram" tone="ok">set</Badge></p>
            <Field label="Bot token" hint="From @BotFather">
              <Input v-model="form.telegramToken" :placeholder="st.telegramTokenSet ? 'saved; type to replace' : '123456:ABC…'" mono />
            </Field>
            <label v-if="st.telegramTokenSet" class="flex items-center gap-2 text-xs"><input v-model="clear.telegramToken" type="checkbox" />Remove</label>
            <Field label="Chat id" hint="Message the bot (or add it to a group), then open api.telegram.org/bot<token>/getUpdates">
              <Input v-model="form.telegramChatId" placeholder="-1001234567890" mono />
            </Field>
          </div>
          <div class="space-y-3">
            <p class="font-medium">Email <Badge v-if="st.channels.email" tone="ok">set</Badge></p>
            <div class="flex gap-2">
              <Field label="SMTP server" class="flex-1"><Input v-model="form.smtpHost" placeholder="smtp.gmail.com" mono /></Field>
              <Field label="Port"><div class="w-20"><Input v-model.number="form.smtpPort" type="number" /></div></Field>
            </div>
            <Field label="Username"><Input v-model="form.smtpUser" mono /></Field>
            <Field label="Password">
              <Input v-model="form.smtpPass" type="password" :placeholder="st.smtpPassSet ? 'saved; type to replace' : ''" autocomplete="new-password" />
            </Field>
            <label v-if="st.smtpPassSet" class="flex items-center gap-2 text-xs"><input v-model="clear.smtpPass" type="checkbox" />Remove</label>
            <Field label="From"><Input v-model="form.emailFrom" placeholder="alerts@varion.one" mono /></Field>
            <Field label="To" hint="Several addresses separated by commas"><Input v-model="form.emailTo" placeholder="you@example.com" mono /></Field>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Button type="submit" :loading="save.isPending.value">Save</Button>
          <Button type="button" variant="secondary" :disabled="!anyChannel" :loading="test.isPending.value" @click="test.mutate()">Send a test</Button>
          <span v-if="saved" class="text-xs text-ok">Saved</span>
          <span v-for="d in test.data.value ?? []" :key="d.channel" :class="['text-xs', d.ok ? 'text-ok' : 'text-bad']">
            {{ d.channel }}: {{ d.ok ? 'sent' : d.error }}
          </span>
        </div>
        <p v-if="save.error.value" class="text-sm text-bad">{{ errorMessage(save.error.value) }}</p>
        <p v-if="test.error.value" class="text-sm text-bad">{{ errorMessage(test.error.value) }}</p>
        <p class="text-xs text-fg-muted">Checks run on this dashboard, so they only happen while it's running.</p>
      </form>
    </Card>

    <Card title="Recent alerts" flush>
      <p v-if="!list.data.value?.length" class="px-4 py-3 text-sm text-fg-muted">None yet.</p>
      <ul class="divide-y divide-border">
        <li v-for="a in list.data.value ?? []" :key="a.id" class="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
          <Badge :tone="a.status === 'firing' ? 'bad' : a.status === 'resolved' ? 'ok' : a.kind === 'test' ? 'neutral' : 'warn'">
            {{ a.status === 'firing' ? 'ongoing' : a.status === 'resolved' ? 'resolved' : KIND[a.kind] }}
          </Badge>
          <component :is="a.link ? RouterLink : 'span'" :to="a.link ?? undefined" :class="a.link && 'hover:underline'">{{ a.title }}</component>
          <span class="text-xs text-fg-muted" :title="a.detail ?? ''">{{ ago(a.startedAt) }}<template v-if="a.resolvedAt && a.status === 'resolved'">, cleared {{ ago(a.resolvedAt) }}</template></span>
          <span v-if="a.deliveries.some((d) => !d.ok)" class="text-xs text-bad" :title="a.deliveries.filter((d) => !d.ok).map((d) => `${d.channel}: ${d.error}`).join('\n')">not delivered to {{ a.deliveries.filter((d) => !d.ok).map((d) => d.channel).join(', ') }}</span>
        </li>
      </ul>
    </Card>
  </div>
</template>
