<script setup lang="ts">
// A client's own domains (admin.clientdomain.com): add one, see the DNS record it needs, check it, connect it.
import {computed, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {ExternalLink, RefreshCw, Trash2} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'

const props = defineProps<{
  deploymentId: string
  components: {key: string; name: string; kind: string; version: string | null}[]
  busy: boolean
}>()
const emit = defineEmits<{started: [r: {taskId: string}]}>()
const qc = useQueryClient()

const list = useQuery({
  queryKey: computed(() => ['domains.list', props.deploymentId]),
  queryFn: () => trpc.domains.list.query({deploymentId: props.deploymentId}),
})
const reload = () => qc.invalidateQueries({queryKey: ['domains.list']})

const adding = ref(false)
const form = ref({component: '', hostname: ''})
const apiKey = computed(() => props.components.find((c) => c.kind === 'api')?.key ?? null)
function openAdd(preset?: {component: string; hostname: string}) {
  form.value = preset ?? {component: props.components.find((c) => c.kind === 'spa')?.key ?? props.components[0]?.key ?? '', hostname: ''}
  add.reset()
  adding.value = true
}
const add = useMutation({
  mutationFn: () => trpc.domains.add.mutate({deploymentId: props.deploymentId, component: form.value.component, hostname: form.value.hostname}),
  onSuccess: () => {
    adding.value = false
    reload()
  },
})
const check = useMutation({mutationFn: (id: string) => trpc.domains.check.mutate({id}), onSettled: reload})
const connect = useMutation({
  mutationFn: (id: string) => trpc.domains.connect.mutate({id}),
  onSuccess: (r) => emit('started', r),
  onSettled: reload,
})
const removing = ref<{id: string; hostname: string; status: string} | null>(null)
const removeOpen = computed({get: () => !!removing.value, set: (v) => !v && (removing.value = null)})
const remove = useMutation({
  mutationFn: () => trpc.domains.remove.mutate({id: removing.value!.id}),
  onSuccess: (r) => {
    removing.value = null
    if (r.taskId) emit('started', {taskId: r.taskId})
  },
  onSettled: reload,
})
const error = computed(() => add.error.value ?? check.error.value ?? connect.error.value ?? remove.error.value)
</script>

<template>
  <Card title="Custom domains" description="Names on other domains, served next to the base-domain ones. The base-domain name stays the main one." flush>
    <template #actions>
      <Button size="sm" variant="secondary" :disabled="list.data.value?.migrating" @click="openAdd()">Add domain</Button>
    </template>
    <p v-if="list.data.value?.migrating" class="px-4 py-3 text-sm text-fg-muted">Domains can be added once the migration is live.</p>
    <p v-else-if="list.data.value && !list.data.value.aliases.length" class="px-4 py-3 text-sm text-fg-muted">None yet.</p>
    <ul class="divide-y divide-border">
      <li v-for="a in list.data.value?.aliases ?? []" :key="a.id" class="space-y-2 px-4 py-3">
        <div class="flex flex-wrap items-center gap-2">
          <a v-if="a.status === 'active'" :href="`https://${a.hostname}/`" target="_blank" rel="noopener" class="inline-flex items-center gap-1 font-mono text-sm hover:underline">
            {{ a.hostname }}<ExternalLink class="size-3" />
          </a>
          <span v-else class="font-mono text-sm">{{ a.hostname }}</span>
          <span class="text-xs text-fg-muted">{{ a.componentName }}</span>
          <Badge v-if="a.status === 'active'" tone="ok">served</Badge>
          <Badge v-else-if="a.lastCheck?.ok" tone="ok">DNS ready</Badge>
          <Badge v-else tone="warn">waiting for DNS</Badge>
          <Badge v-if="a.status === 'active' && a.lastCheck?.via === 'a'" tone="warn" title="An A record doesn't follow the deployment to another server">pinned to IP</Badge>
          <div class="ml-auto flex items-center gap-1">
            <Button size="sm" variant="ghost" :loading="check.isPending.value && check.variables.value === a.id" @click="check.mutate(a.id)"><RefreshCw class="size-3.5" />Check DNS</Button>
            <Button v-if="a.status !== 'active'" size="sm" :disabled="busy || !a.lastCheck?.ok" :loading="connect.isPending.value && connect.variables.value === a.id" @click="connect.mutate(a.id)">Connect</Button>
            <Button size="icon" variant="ghost" title="Remove" :disabled="busy" @click="(removing = a), remove.reset()"><Trash2 class="size-4" /></Button>
          </div>
        </div>
        <div v-if="a.status !== 'active'" class="rounded-md border border-border bg-muted/50 p-3 text-xs">
          <p class="mb-2 text-fg-muted">Add this record where the domain's DNS is managed:</p>
          <table class="font-mono">
            <tbody>
              <tr><td class="pr-4 text-fg-muted">Type</td><td>CNAME</td></tr>
              <tr><td class="pr-4 text-fg-muted">Name</td><td>{{ a.hostname }}</td></tr>
              <tr><td class="pr-4 text-fg-muted">Target</td><td>{{ a.target ?? '?' }}</td></tr>
            </tbody>
          </table>
          <p class="mt-2 text-fg-muted">
            For the domain's root (no subdomain), which can't be a CNAME, use an A record to <span class="font-mono">{{ list.data.value?.serverIp }}</span> instead.
            On Cloudflare, set the record to "DNS only" (grey cloud).
          </p>
        </div>
        <div v-if="a.missingApi" class="flex flex-wrap items-center gap-2 rounded-md border border-warn/40 bg-warn/10 p-3 text-xs">
          <p class="flex-1">
            Sign-in on {{ a.hostname }} needs the backend on the same domain too, e.g. <span class="font-mono">{{ a.missingApi }}</span>:
            browsers only send the session cookie to an API on the page's own domain.
          </p>
          <Button v-if="apiKey" size="sm" variant="secondary" @click="openAdd({component: apiKey, hostname: a.missingApi})">Add {{ a.missingApi }}</Button>
        </div>
        <p v-else-if="a.apiHost" class="text-xs text-fg-muted">Calls the backend at <span class="font-mono">{{ a.apiHost }}</span></p>
        <p v-if="a.lastCheck" class="text-xs" :class="a.lastCheck.ok ? 'text-fg-muted' : 'text-warn'">{{ a.lastCheck.message }} · checked {{ ago(a.lastCheck.at) }}</p>
      </li>
    </ul>
    <p v-if="error" class="px-4 pb-3 text-sm text-bad">{{ errorMessage(error) }}</p>

    <Modal v-model:open="adding" title="Add a custom domain" description="Nothing changes on the server until its DNS points here and you connect it.">
      <div class="space-y-3">
        <label class="block text-sm">
          <span class="mb-1 block text-fg-muted">Serves</span>
          <select v-model="form.component" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm">
            <option v-for="c in components" :key="c.key" :value="c.key">{{ c.name }}</option>
          </select>
        </label>
        <label class="block text-sm">
          <span class="mb-1 block text-fg-muted">Hostname</span>
          <Input v-model="form.hostname" placeholder="admin.clientdomain.com" mono />
        </label>
        <p v-if="add.error.value" class="text-sm text-bad">{{ errorMessage(add.error.value) }}</p>
        <div class="flex justify-end gap-2">
          <Button variant="ghost" @click="adding = false">Cancel</Button>
          <Button :disabled="!form.hostname.trim() || !form.component" :loading="add.isPending.value" @click="add.mutate()">Add</Button>
        </div>
      </div>
    </Modal>

    <Modal v-model:open="removeOpen" :title="`Remove ${removing?.hostname}?`">
      <p class="mb-3 text-sm">
        <template v-if="removing?.status === 'active'">
          The dashboard stops serving it, redeploying the app at the same version. Anyone using this address loses access until it's added again.
        </template>
        <template v-else>It isn't served yet, so nothing on the server changes.</template>
        Its DNS record is left alone; remove it at the domain's DNS provider.
      </p>
      <p v-if="remove.error.value" class="mb-3 text-sm text-bad">{{ errorMessage(remove.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="ghost" @click="removing = null">Cancel</Button>
        <Button variant="danger" :loading="remove.isPending.value" @click="remove.mutate()">Remove</Button>
      </div>
    </Modal>
  </Card>
</template>
