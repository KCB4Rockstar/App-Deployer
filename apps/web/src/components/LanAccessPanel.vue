<script setup lang="ts">
// Local network access for a client on a machine at its site: Caddy serves its components on ports of the machine's
// own network too (http://192.168.2.100:1000, http://homeserver.local:1000), so people there reach it without the
// internet. On a move from pm2 it takes the ports nginx and pm2 used, at the switch-over, and is on by default there:
// settings never saved mean the suggested ones; turned off is saved as no ports. Shown for clients on local servers.
import {computed, reactive, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Input from '@/components/ui/Input.vue'

type Settings = {ports: Record<string, number>; addresses: string[]}
const props = defineProps<{
  deploymentId: string
  components: {key: string; name: string; kind: string}[]
  busy: boolean
  /** VEC (the admin, the backend's CORS); otherwise another app, whose services get ports (workers have none). */
  vec?: boolean
}>()
const emit = defineEmits<{started: [r: {taskId: string}]}>()

const qc = useQueryClient()
const q = useQuery({
  queryKey: computed(() => ['lan.get', props.deploymentId]),
  queryFn: () => trpc.lan.get.query({deploymentId: props.deploymentId}),
})
const empty = {settings: null, suggested: null, addresses: [], agentSince: '', agentReady: true, live: true, fromPm2: false}
const lan = computed(() => q.data.value ?? empty)
const live = computed(() => lan.value.live)

const on = ref(false)
const addresses = ref('')
const ports = reactive<Record<string, string>>({})
// Every component can have a local port; one left empty stays off the site's network. The backend first.
const portable = computed(() =>
  props.vec === false
    ? props.components.filter((c) => c.kind === 'service')
    : [...props.components].sort((a, b) => Number(b.kind === 'api') - Number(a.kind === 'api')),
)

const hasPorts = (s: Settings | null | undefined) => !!s && Object.keys(s.ports).length > 0
// What's in effect: the saved settings, or (never saved) the suggested ones.
const current = computed(() => (lan.value.settings ? lan.value.settings : hasPorts(lan.value.suggested) ? lan.value.suggested : null))
const currentOn = computed(() => hasPorts(current.value))

function load() {
  const s = hasPorts(current.value) ? current.value : lan.value.suggested
  on.value = currentOn.value
  addresses.value = (s?.addresses.length ? s.addresses : lan.value.addresses).join(', ')
  for (const c of portable.value) ports[c.key] = s?.ports[c.key] ? String(s.ports[c.key]) : ''
}
watch(lan, load, {immediate: true, deep: true})

const dirty = computed(() => {
  if (on.value !== currentOn.value) return true
  const s = current.value
  if (!on.value || !s) return false
  return addresses.value !== s.addresses.join(', ') || portable.value.some((c) => ports[c.key] !== (s.ports[c.key] ? String(s.ports[c.key]) : ''))
})

const save = useMutation({
  mutationFn: () =>
    trpc.lan.set.mutate({
      deploymentId: props.deploymentId,
      settings: on.value
        ? {
            addresses: addresses.value.split(/[\s,]+/).filter(Boolean),
            ports: Object.fromEntries(Object.entries(ports).filter(([, v]) => v.trim()).map(([k, v]) => [k, Number(v)])),
          }
        : null,
    }),
  onSuccess: (r) => {
    qc.invalidateQueries({queryKey: ['lan.get']})
    qc.invalidateQueries({queryKey: ['migrations.get']})
    if (r.taskId) emit('started', {taskId: r.taskId})
  },
})
const firstAddress = computed(() => addresses.value.split(/[\s,]+/).filter(Boolean)[0] ?? "<machine's address>")
</script>

<template>
  <Card v-if="q.data.value" title="Local network access">
    <template #actions>
      <label class="flex items-center gap-2 text-xs">
        <input v-model="on" type="checkbox" class="size-4" />
        Serve on the site's network too
      </label>
    </template>
    <p class="text-xs text-fg-muted">
      <template v-if="on">
        {{ live ? 'Caddy serves' : 'At the switch-over, Caddy serves' }} these ports of the machine's own network too, so people on the site open
        <span class="font-mono">http://{{ firstAddress }}:{{ ports.admin || Object.values(ports).find((p) => p.trim()) || '…' }}</span>, and it works
        without the internet. Every deploy keeps them on the new version.
        <template v-if="lan.fromPm2">
          On ports nginx or pm2 used, nginx's site is taken out of use (kept, not deleted) and put back if you switch back to pm2.
        </template>
      </template>
      <template v-else>
        Off: {{ vec === false ? "it's" : 'the deployment is' }} only reachable through its tunnel addresses.
        {{ live ? '' : "After the switch-over, nginx's local site would still show the old admin, and its calls to pm2's backend port would fail." }}
      </template>
    </p>
    <div v-if="on" class="mt-2 grid max-w-xl gap-2 sm:grid-cols-3">
      <label v-if="vec !== false" class="text-xs text-fg-muted sm:col-span-3">
        Addresses people use (optional){{ lan.addresses.length ? `: it reports ${lan.addresses.join(', ')}` : '' }}
        <Input v-model="addresses" mono class="mt-1" placeholder="192.168.2.100, homeserver.local" />
        <span class="mt-1 block">
          Newer backend, admin and inventory assistant releases work at any of the machine's addresses or names (an IP that changes, a
          .local name), so this is only needed for older ones. A .local name is set on the server's page.
        </span>
      </label>
      <p class="text-xs text-fg-muted sm:col-span-3">
        {{ vec === false ? 'Each service' : 'Any component' }} can have its own port; one left empty stays off the site's network.
      </p>
      <label v-for="c in portable" :key="c.key" class="text-xs text-fg-muted">
        {{ c.name }} port
        <Input v-model="ports[c.key]" mono inputmode="numeric" class="mt-1" :placeholder="c.kind === 'api' ? '3015' : c.key === 'admin' ? '1000' : vec === false ? '8080' : 'off'" />
      </label>
    </div>
    <p v-if="on && !lan.agentReady" class="mt-2 text-xs text-warn">
      Needs agent {{ lan.agentSince }} or later on the machine{{ live ? '' : ' by the switch-over' }}. Update it on the server's page.
    </p>
    <div v-if="dirty" class="mt-2 flex items-center gap-2">
      <Button size="sm" :disabled="busy" :loading="save.isPending.value" @click="save.mutate()">
        {{ live ? (on ? 'Save and apply now' : 'Turn off now') : 'Save for the switch-over' }}
      </Button>
      <span v-if="live && on && vec !== false" class="text-xs text-fg-muted">The backend is redeployed at its version so it accepts the local addresses.</span>
    </div>
    <div v-else-if="live && currentOn" class="mt-2">
      <Button size="sm" variant="secondary" :disabled="busy" :loading="save.isPending.value" :title="vec === false ? 'Takes the ports again' : 'Redeploys the backend at its version and takes the ports again'" @click="save.mutate()">
        Apply again
      </Button>
    </div>
    <p v-if="save.error.value" class="mt-1 text-xs text-bad">{{ errorMessage(save.error.value) }}</p>
  </Card>
</template>
