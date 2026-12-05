<script setup lang="ts">
// Alert notifications in this browser: on or off, per browser and per person. The browser asks first; nothing is
// turned on without that.
import {onMounted, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {BellRing, BellOff} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import {pushState, turnPushOff, turnPushOn, type PushState} from '@/lib/push'
import Button from '@/components/ui/Button.vue'
import Badge from '@/components/ui/Badge.vue'

defineProps<{compact?: boolean}>()
const qc = useQueryClient()
const state = ref<PushState | null>(null)
onMounted(async () => (state.value = await pushState()))
const devices = useQuery({queryKey: ['alerts.pushDevices'], queryFn: () => trpc.alerts.pushDevices.query()})

const toggle = useMutation({
  mutationFn: () => (state.value === 'on' ? turnPushOff() : turnPushOn()),
  onSuccess: (s) => {
    state.value = s
    void qc.invalidateQueries({queryKey: ['alerts.pushDevices']})
  },
})
const test = useMutation({mutationFn: () => trpc.alerts.pushTest.mutate()})
const removeDevice = useMutation({
  mutationFn: (endpoint: string) => trpc.alerts.pushUnsubscribe.mutate({endpoint}),
  onSuccess: () => qc.invalidateQueries({queryKey: ['alerts.pushDevices']}),
})

const WHY: Partial<Record<PushState, string>> = {
  unsupported: "This browser can't show notifications from websites.",
  insecure: 'Notifications need the dashboard on https (or localhost).',
  blocked: "Notifications are blocked for this site. Allow them in the browser's site settings (the icon left of the address), then come back.",
}
</script>

<template>
  <div class="space-y-2 text-sm">
    <div class="flex flex-wrap items-center gap-2">
      <BellRing v-if="state === 'on'" class="size-4 text-ok" /><BellOff v-else class="size-4 text-fg-muted" />
      <span class="font-medium">Notifications in this browser</span>
      <Badge v-if="state === 'on'" tone="ok">on</Badge>
      <Badge v-else-if="state && WHY[state]" tone="warn">{{ state === 'blocked' ? 'blocked' : 'not available' }}</Badge>
      <Badge v-else-if="state === 'off'">off</Badge>
      <span class="ml-auto flex gap-2">
        <Button v-if="state === 'on' || state === 'off'" size="sm" :variant="state === 'on' ? 'secondary' : 'primary'" :loading="toggle.isPending.value" @click="toggle.mutate()">
          {{ state === 'on' ? 'Turn off' : 'Turn on' }}
        </Button>
        <Button v-if="state === 'on'" size="sm" variant="ghost" :loading="test.isPending.value" @click="test.mutate()">Send a test</Button>
      </span>
    </div>
    <p v-if="!compact" class="text-xs text-fg-muted">
      Alerts pop up on this computer or phone even when no dashboard tab is open (while the browser runs). The browser asks you first. Each
      person turns them on in each browser they use.
    </p>
    <p v-if="state && WHY[state]" class="text-xs text-warn">{{ WHY[state] }}</p>
    <p v-if="test.isSuccess.value" class="text-xs text-ok">Sent. It should appear in a few seconds.</p>
    <p v-if="toggle.error.value || test.error.value" class="text-xs text-bad">{{ errorMessage(toggle.error.value ?? test.error.value) }}</p>
    <ul v-if="!compact && devices.data.value?.length" class="space-y-0.5 text-xs text-fg-muted">
      <li v-for="d in devices.data.value" :key="d.endpoint" class="flex items-center gap-2">
        {{ d.device ?? 'A browser' }} · on since {{ ago(d.createdAt) }}{{ d.lastSentAt ? ` · last sent ${ago(d.lastSentAt)}` : '' }}
        <button type="button" class="underline hover:text-fg" @click="removeDevice.mutate(d.endpoint)">remove</button>
      </li>
    </ul>
  </div>
</template>
