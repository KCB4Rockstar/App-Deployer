<script setup lang="ts">
// Local network access for a client moving to containers on a machine at its site: after the switch-over, Caddy
// serves the admin and the backend on the same ports of the machine's network that nginx and pm2 used, so people on
// the site keep their addresses (http://192.168.2.100:1000).
import {computed, reactive, ref, watch} from 'vue'
import {useMutation} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'

type Settings = {ports: Record<string, number>; addresses: string[]}
const props = defineProps<{
  migrationId: string
  live: boolean
  lan: {settings: Settings | null; suggested: Settings | null; addresses: string[]; agentSince: string; agentReady: boolean}
  components: {key: string; name: string; kind: string}[]
  busy: boolean
}>()
const emit = defineEmits<{saved: [r: {taskId: string | null}]}>()

const on = ref(false)
const addresses = ref('')
const ports = reactive<Record<string, string>>({})
// The components that can have a local port: the backend and the admin (a static site).
const portable = computed(() => props.components.filter((c) => c.kind === 'api' || c.key === 'admin'))

function load() {
  const s = props.lan.settings ?? props.lan.suggested
  on.value = !!props.lan.settings
  addresses.value = (s?.addresses.length ? s.addresses : props.lan.addresses).join(', ')
  for (const c of portable.value) ports[c.key] = s?.ports[c.key] ? String(s.ports[c.key]) : ''
}
watch(() => props.lan, load, {immediate: true, deep: true})

const dirty = computed(() => {
  const s = props.lan.settings
  if (!on.value) return !!s
  if (!s) return true
  return addresses.value !== s.addresses.join(', ') || portable.value.some((c) => ports[c.key] !== (s.ports[c.key] ? String(s.ports[c.key]) : ''))
})

const save = useMutation({
  mutationFn: () =>
    trpc.migrations.setLan.mutate({
      id: props.migrationId,
      settings: on.value
        ? {
            addresses: addresses.value.split(/[\s,]+/).filter(Boolean),
            ports: Object.fromEntries(Object.entries(ports).filter(([, v]) => v.trim()).map(([k, v]) => [k, Number(v)])),
          }
        : null,
    }),
  onSuccess: (r) => emit('saved', r),
})
const firstAddress = computed(() => addresses.value.split(/[\s,]+/).filter(Boolean)[0] ?? '<address>')
</script>

<template>
  <div class="rounded-md border border-border p-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="font-medium">Local network access</p>
      <label class="flex items-center gap-2 text-xs">
        <input v-model="on" type="checkbox" class="size-4" />
        Serve on the site's network too
      </label>
    </div>
    <p class="mt-1 text-xs text-fg-muted">
      <template v-if="on">
        {{ live ? 'Caddy serves' : 'At the switch-over, Caddy takes over' }} these ports of the machine's own network from nginx and pm2, so people on the
        site keep opening <span class="font-mono">http://{{ firstAddress }}:{{ ports.admin || '…' }}</span>, and it works without the internet. nginx's
        site on those ports is taken out of use (kept, not deleted) and put back if you switch back to pm2. Every deploy keeps them on the new version.
      </template>
      <template v-else>
        Off: the client is only reachable through its tunnel addresses. {{ live ? '' : "After the switch-over, nginx's local site would still show the old admin, and its calls to pm2's backend port would fail." }}
      </template>
    </p>
    <div v-if="on" class="mt-2 grid max-w-xl gap-2 sm:grid-cols-3">
      <label class="text-xs text-fg-muted sm:col-span-3">
        The machine's address{{ lan.addresses.length ? ` (it reports ${lan.addresses.join(', ')})` : '' }}
        <Input v-model="addresses" mono class="mt-1" placeholder="192.168.2.100" />
      </label>
      <label v-for="c in portable" :key="c.key" class="text-xs text-fg-muted">
        {{ c.name }} port
        <Input v-model="ports[c.key]" mono inputmode="numeric" class="mt-1" :placeholder="c.kind === 'api' ? '3015' : '1000'" />
      </label>
    </div>
    <p v-if="on && !lan.agentReady" class="mt-2 text-xs text-warn">
      Needs agent {{ lan.agentSince }} or later on the machine{{ live ? '' : ' by the switch-over' }}. Update it on the server's page.
    </p>
    <div v-if="dirty" class="mt-2 flex items-center gap-2">
      <Button size="sm" :disabled="busy" :loading="save.isPending.value" @click="save.mutate()">
        {{ live ? (on ? 'Save and apply now' : 'Turn off now') : 'Save for the switch-over' }}
      </Button>
      <span v-if="live && on" class="text-xs text-fg-muted">The backend is redeployed at its version so it accepts the local addresses.</span>
    </div>
    <div v-else-if="live && lan.settings" class="mt-2">
      <Button size="sm" variant="secondary" :disabled="busy" :loading="save.isPending.value" title="Redeploys the backend at its version and takes the ports again" @click="save.mutate()">
        Apply again
      </Button>
    </div>
    <p v-if="save.error.value" class="mt-1 text-xs text-bad">{{ errorMessage(save.error.value) }}</p>
  </div>
</template>
