<script setup lang="ts">
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Plus} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import Modal from '@/components/ui/Modal.vue'
import Empty from '@/components/ui/Empty.vue'

const qc = useQueryClient()
const providers = useQuery({queryKey: ['providers.list'], queryFn: () => trpc.providers.list.query()})
const zones = useQuery({queryKey: ['dns.zones'], queryFn: () => trpc.dns.zones.query()})

// ---- providers
const addingProvider = ref(false)
const pForm = ref({name: 'DigitalOcean', token: ''})
watch(addingProvider, (v) => v && (pForm.value = {name: 'DigitalOcean', token: ''}))
const createProvider = useMutation({
  mutationFn: () => trpc.providers.create.mutate({kind: 'digitalocean', name: pForm.value.name.trim(), token: pForm.value.token.trim()}),
  onSuccess: () => {
    addingProvider.value = false
    qc.invalidateQueries({queryKey: ['providers.list']})
  },
})
const testResult = ref<Record<string, string>>({})
const testProvider = useMutation({
  mutationFn: (id: string) => trpc.providers.test.mutate({id}),
  onSuccess: (r, id) => (testResult.value[id] = `OK: ${r.email}${r.team ? ` (${r.team})` : ''}`),
  onError: (e, id) => (testResult.value[id] = errorMessage(e)),
})

// ---- zones
const addingZone = ref(false)
const zForm = ref({providerId: '', domain: '', role: 'base' as 'base' | 'custom'})
const hasBase = computed(() => (zones.data.value ?? []).some((z) => z.role === 'base'))
watch(addingZone, (v) => {
  if (!v) return
  const first = providers.data.value?.find((p) => p.hasToken)
  zForm.value = {providerId: first?.id ?? '', domain: hasBase.value ? '' : 'varion.one', role: hasBase.value ? 'custom' : 'base'}
})
const domains = useQuery({
  queryKey: computed(() => ['providers.domains', zForm.value.providerId]),
  queryFn: () => trpc.providers.domains.query({id: zForm.value.providerId}),
  enabled: computed(() => addingZone.value && !!zForm.value.providerId),
})
const addZone = useMutation({
  mutationFn: () => trpc.dns.addZone.mutate(zForm.value),
  onSuccess: () => {
    addingZone.value = false
    qc.invalidateQueries({queryKey: ['dns.zones']})
    qc.invalidateQueries({queryKey: ['dns.discovery']})
  },
})
const removeZone = useMutation({
  mutationFn: (id: string) => trpc.dns.removeZone.mutate({id}),
  onSuccess: () => qc.invalidateQueries({queryKey: ['dns.zones']}),
})
</script>

<template>
  <div class="space-y-6">
    <Card title="Provider accounts" description="API tokens are encrypted at rest. Phase 1 only reads: droplets, managed databases and DNS records.">
      <template #actions><Button size="sm" @click="addingProvider = true"><Plus class="size-4" />Add DigitalOcean account</Button></template>
      <Empty v-if="providers.data.value?.length === 0" title="No accounts yet" body="Create a DigitalOcean token with read access (and DNS write access for later phases)." />
      <ul v-else class="divide-y divide-border">
        <li v-for="p in providers.data.value" :key="p.id" class="flex items-center gap-3 py-2">
          <span class="font-medium">{{ p.name }}</span>
          <Badge>{{ p.kind }}</Badge>
          <span v-if="testResult[p.id]" class="text-xs text-fg-muted">{{ testResult[p.id] }}</span>
          <Button size="sm" variant="secondary" class="ml-auto" :loading="testProvider.isPending.value && testProvider.variables.value === p.id" @click="testProvider.mutate(p.id)">Test</Button>
        </li>
      </ul>
    </Card>

    <Card
      title="DNS zones"
      description="The base zone (varion.one) is where every deployment gets its hostnames. Add a client's own domain as a custom zone when you manage it or have credentials for its provider; otherwise the dashboard will show the record to add by hand."
    >
      <template #actions><Button size="sm" :disabled="!providers.data.value?.length" @click="addingZone = true"><Plus class="size-4" />Add zone</Button></template>
      <Empty v-if="zones.data.value?.length === 0" title="No zones yet" />
      <ul v-else class="divide-y divide-border">
        <li v-for="z in zones.data.value" :key="z.id" class="flex items-center gap-3 py-2">
          <span class="font-mono text-sm">{{ z.domain }}</span>
          <Badge :tone="z.role === 'base' ? 'ok' : 'neutral'">{{ z.role }}</Badge>
          <span class="text-xs text-fg-muted">via {{ z.providerName }}</span>
          <Button size="sm" variant="ghost" class="ml-auto" @click="removeZone.mutate(z.id)">Remove</Button>
        </li>
      </ul>
    </Card>
  </div>

  <Modal v-model:open="addingProvider" title="Add a DigitalOcean account">
    <form class="space-y-4" @submit.prevent="createProvider.mutate()">
      <Field label="Name"><Input v-model="pForm.name" /></Field>
      <Field label="API token" hint="DigitalOcean → API → Generate New Token. It's checked before saving."><Input v-model="pForm.token" type="password" mono autocomplete="off" /></Field>
      <p v-if="createProvider.error.value" class="text-sm text-bad">{{ errorMessage(createProvider.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="addingProvider = false">Cancel</Button>
        <Button type="submit" :loading="createProvider.isPending.value">Save</Button>
      </div>
    </form>
  </Modal>

  <Modal v-model:open="addingZone" title="Add a DNS zone">
    <form class="space-y-4" @submit.prevent="addZone.mutate()">
      <Field label="Account">
        <select v-model="zForm.providerId" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm">
          <option v-for="p in providers.data.value?.filter((x) => x.hasToken)" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select>
      </Field>
      <Field label="Domain" :hint="domains.data.value ? `Zones in this account: ${domains.data.value.join(', ') || 'none'}` : undefined">
        <Input v-model="zForm.domain" mono />
      </Field>
      <Field label="Role">
        <select v-model="zForm.role" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm">
          <option value="base" :disabled="hasBase">Base (deployment hostnames)</option>
          <option value="custom">Custom (a client's own domain)</option>
        </select>
      </Field>
      <p v-if="addZone.error.value" class="text-sm text-bad">{{ errorMessage(addZone.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="addingZone = false">Cancel</Button>
        <Button type="submit" :loading="addZone.isPending.value">Add zone</Button>
      </div>
    </form>
  </Modal>
</template>
