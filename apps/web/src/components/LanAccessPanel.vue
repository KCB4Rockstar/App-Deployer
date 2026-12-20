<script setup lang="ts">
// Local network access for a deployment on a machine at the site: Caddy serves its services on ports of the machine's
// own network too (http://192.168.2.100:8081, http://homeserver.local:8081), so people there reach it without the
// internet. Settings never saved mean the suggested ones; turned off is saved as no ports. Shown on local servers.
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
}>()
const emit = defineEmits<{started: [r: {taskId: string}]}>()

const qc = useQueryClient()
const q = useQuery({
  queryKey: computed(() => ['lan.get', props.deploymentId]),
  queryFn: () => trpc.lan.get.query({deploymentId: props.deploymentId}),
})
const empty = {settings: null, suggested: null, addresses: [], agentSince: '', agentReady: true, live: true}
const lan = computed(() => q.data.value ?? empty)
const live = computed(() => lan.value.live)

const on = ref(false)
const addresses = ref('')
const ports = reactive<Record<string, string>>({})
// Every service can have a local port; one left empty stays off the site's network.
const portable = computed(() => props.components.filter((c) => c.kind === 'service'))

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
        
      </template>
      <template v-else>
        Off: it's only reachable through its tunnel addresses.
      </template>
    </p>
    <div v-if="on" class="mt-2 grid max-w-xl gap-2 sm:grid-cols-3">
      <p class="text-xs text-fg-muted sm:col-span-3">
        Each service can have its own port; one left empty stays off the site's network.
      </p>
      <label v-for="c in portable" :key="c.key" class="text-xs text-fg-muted">
        {{ c.name }} port
        <Input v-model="ports[c.key]" mono inputmode="numeric" class="mt-1" :placeholder="'8081'" />
      </label>
    </div>
    <p v-if="on && !lan.agentReady" class="mt-2 text-xs text-warn">
      Needs agent {{ lan.agentSince }} or later on the machine{{ live ? '' : ' by the switch-over' }}. Update it on the server's page.
    </p>
    <div v-if="dirty" class="mt-2 flex items-center gap-2">
      <Button size="sm" :disabled="busy" :loading="save.isPending.value" @click="save.mutate()">
        {{ live ? (on ? 'Save and apply now' : 'Turn off now') : 'Save for the switch-over' }}
      </Button>
    </div>
    <div v-else-if="live && currentOn" class="mt-2">
      <Button size="sm" variant="secondary" :disabled="busy" :loading="save.isPending.value" title="Takes the ports again" @click="save.mutate()">
        Apply again
      </Button>
    </div>
    <p v-if="save.error.value" class="mt-1 text-xs text-bad">{{ errorMessage(save.error.value) }}</p>
  </Card>
</template>
