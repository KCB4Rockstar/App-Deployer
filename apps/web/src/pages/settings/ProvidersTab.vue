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
type TokenKind = 'cloudflare' | 'digitalocean'
const KIND_LABEL: Record<string, string> = {cloudflare: 'Cloudflare', digitalocean: 'DigitalOcean', aws: 'AWS', manual: 'Manual'}
const pForm = ref({kind: 'cloudflare' as TokenKind, name: '', token: ''})
function startAdding(kind: TokenKind) {
  const taken = (providers.data.value ?? []).some((p) => p.kind === kind)
  pForm.value = {kind, name: taken ? '' : KIND_LABEL[kind]!, token: ''}
  addingProvider.value = true
}
/**
 * What a Cloudflare token needs (My Profile → API Tokens → Create Token → Custom token), as Cloudflare's token page
 * groups it: zone permissions in one policy, account permissions (Cloudflare Tunnel) in a second one, since a policy
 * covers either zones or an account. R2 comes later.
 */
const CF_POLICIES = [
  {
    title: 'Policy 1, for your domain',
    resource: 'Resources: your zone (e.g. fellaguy.in), or all zones of the account',
    perms: [
      {group: 'DNS & Zones', perm: 'Zone', level: 'Read', for: 'lists your zones and finds each one by name'},
      {group: 'DNS & Zones', perm: 'DNS', level: 'Edit', for: 'lists, creates and removes DNS records'},
    ],
  },
  {
    title: 'Policy 2, for your account (Add new policy)',
    resource: 'Resources: your account. Search "Tunnel" if it isn’t under that group',
    perms: [{group: 'Cloudflare One / Zero Trust', perm: 'Cloudflare Tunnel', level: 'Edit', for: 'creates and configures a tunnel for each local server'}],
  },
]
/**
 * The custom scopes a token needs (DigitalOcean → API → Generate New Token → Custom Scopes). DigitalOcean adds what
 * each one depends on (regions, sizes and actions read for the database ones) when it's ticked.
 */
const SCOPES = [
  {scope: 'account:read', for: "Test: shows which account the token is for"},
  {scope: 'droplet:read', for: 'Lists the droplets to add as servers'},
  {scope: 'database:read', for: 'Lists the database clusters and their storage'},
  {scope: 'database:update', for: "Adds a server to a cluster's trusted sources"},
  {scope: 'domain:read', for: 'Lists DNS zones and records'},
  {scope: 'domain:create', for: "Creates a client's DNS records"},
  {scope: 'domain:update', for: 'Points records at another server when a client moves'},
  {scope: 'domain:delete', for: "Removes a deleted client's records"},
]
const renaming = ref<{id: string; name: string} | null>(null)
const rename = useMutation({
  mutationFn: () => trpc.providers.rename.mutate({id: renaming.value!.id, name: renaming.value!.name.trim()}),
  onSuccess: () => {
    renaming.value = null
    for (const k of ['providers.list', 'dns.zones', 'clusters.list', 'servers.list']) qc.invalidateQueries({queryKey: [k]})
  },
})
const createProvider = useMutation({
  mutationFn: () => trpc.providers.create.mutate({kind: pForm.value.kind, name: pForm.value.name.trim(), token: pForm.value.token.trim()}),
  onSuccess: () => {
    addingProvider.value = false
    qc.invalidateQueries({queryKey: ['providers.list']})
  },
})
const replacing = ref<{id: string; name: string; kind: string; token: string} | null>(null)
const setToken = useMutation({
  mutationFn: () => trpc.providers.setToken.mutate({id: replacing.value!.id, token: replacing.value!.token.trim()}),
  onSuccess: () => {
    replacing.value = null
    qc.invalidateQueries({queryKey: ['providers.list']})
  },
})
// ---- remove (moving what uses the account to another one)
const removingProvider = ref<{id: string; name: string; kind: string} | null>(null)
const moveTo = ref('')
const removeOpen = computed({get: () => !!removingProvider.value, set: (v) => !v && (removingProvider.value = null)})
const others = computed(() => (providers.data.value ?? []).filter((p) => p.id !== removingProvider.value?.id))
watch(removingProvider, (v) => v && (moveTo.value = others.value[0]?.id ?? ''))
const usage = useQuery({
  queryKey: computed(() => ['providers.usage', removingProvider.value?.id]),
  queryFn: () => trpc.providers.usage.query({id: removingProvider.value!.id}),
  enabled: computed(() => !!removingProvider.value),
})
const inUse = computed(() => {
  const u = usage.data.value
  return !!u && u.zones.length + u.servers.length + u.clusters.length > 0
})
const removeProvider = useMutation({
  mutationFn: () => trpc.providers.remove.mutate({id: removingProvider.value!.id, moveTo: inUse.value ? moveTo.value || undefined : undefined}),
  onSuccess: () => {
    removingProvider.value = null
    for (const k of ['providers.list', 'dns.zones', 'clusters.list', 'servers.list']) qc.invalidateQueries({queryKey: [k]})
  },
})
const testResult = ref<Record<string, string>>({})
const testProvider = useMutation({
  mutationFn: (id: string) => trpc.providers.test.mutate({id}),
  onSuccess: (r, id) =>
    (testResult.value[id] = r.zones ? `OK: zones ${r.zones.join(', ') || '(none)'}` : `OK: ${r.email}${r.team ? ` (${r.team})` : ''}`),
  onError: (e, id) => (testResult.value[id] = errorMessage(e)),
})

// ---- zones
const addingZone = ref(false)
const zForm = ref({providerId: '', domain: '', role: 'base' as 'base' | 'custom'})
const hasBase = computed(() => (zones.data.value ?? []).some((z) => z.role === 'base'))
watch(addingZone, (v) => {
  if (!v) return
  const first = providers.data.value?.find((p) => p.hasToken)
  zForm.value = {providerId: first?.id ?? '', domain: '', role: hasBase.value ? 'custom' : 'base'}
})
// A Cloudflare zone can be used as a whole or from a subdomain down (apps.fellaguy.in in fellaguy.in).
const zoneHint = computed(() => {
  const list = domains.data.value
  if (!list) return undefined
  const kind = providers.data.value?.find((p) => p.id === zForm.value.providerId)?.kind
  const zonesText = `Zones in this account: ${list.join(', ') || 'none'}`
  return kind === 'cloudflare' && list.length ? `${zonesText}. Or a subdomain of one, such as apps.${list[0]}, to keep the dashboard's records under it.` : zonesText
})
const domains = useQuery({
  queryKey: computed(() => ['providers.domains', zForm.value.providerId]),
  queryFn: () => trpc.providers.domains.query({id: zForm.value.providerId}),
  enabled: computed(() => addingZone.value && !!zForm.value.providerId),
})
// Pre-fills the domain when the account has exactly one zone not added yet.
watch(
  () => domains.data.value,
  (list) => {
    const free = (list ?? []).filter((d) => !(zones.data.value ?? []).some((z) => z.domain === d))
    if (!zForm.value.domain && free.length === 1) zForm.value.domain = free[0]!
  },
)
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
    <Card
      title="Provider accounts"
      description="API tokens are encrypted at rest. Cloudflare manages DNS for your domain. DigitalOcean is optional: droplets, managed databases and DNS zones hosted there."
    >
      <template #actions>
        <Button size="sm" @click="startAdding('cloudflare')"><Plus class="size-4" />Add Cloudflare account</Button>
        <Button size="sm" variant="secondary" @click="startAdding('digitalocean')"><Plus class="size-4" />Add DigitalOcean account</Button>
      </template>
      <Empty v-if="providers.data.value?.length === 0" title="No accounts yet" body="Add your Cloudflare account to manage your domain's DNS. The form says which token permissions to give it." />
      <ul v-else class="divide-y divide-border">
        <li v-for="p in providers.data.value" :key="p.id" class="flex items-center gap-3 py-2">
          <span class="font-medium">{{ p.name }}</span>
          <Badge>{{ KIND_LABEL[p.kind] ?? p.kind }}</Badge>
          <span v-if="testResult[p.id]" class="text-xs text-fg-muted">{{ testResult[p.id] }}</span>
          <Button size="sm" variant="secondary" class="ml-auto" :loading="testProvider.isPending.value && testProvider.variables.value === p.id" @click="testProvider.mutate(p.id)">Test</Button>
          <Button size="sm" variant="secondary" @click="(renaming = {id: p.id, name: p.name}), (replacing = null)">Rename</Button>
          <Button v-if="p.kind !== 'manual'" size="sm" variant="secondary" @click="(replacing = {id: p.id, name: p.name, kind: p.kind, token: ''}), (renaming = null)">Replace token</Button>
          <Button size="sm" variant="ghost" @click="removingProvider = {id: p.id, name: p.name, kind: p.kind}">Remove</Button>
        </li>
      </ul>
      <form v-if="renaming" class="mt-3 grid max-w-xl gap-3 border-t border-border pt-3" @submit.prevent="rename.mutate()">
        <Field label="Name" hint="Only how it's shown here; nothing changes at the provider.">
          <Input v-model="renaming.name" />
        </Field>
        <div class="flex gap-2">
          <Button type="submit" :disabled="!renaming.name.trim()" :loading="rename.isPending.value">Rename</Button>
          <Button variant="ghost" @click="renaming = null">Cancel</Button>
        </div>
        <p v-if="rename.error.value" class="text-sm text-bad">{{ errorMessage(rename.error.value) }}</p>
      </form>
      <form v-if="replacing" class="mt-3 grid max-w-xl gap-3 border-t border-border pt-3" @submit.prevent="setToken.mutate()">
        <Field :label="`New API token for ${replacing.name}`" :hint="`Checked with ${KIND_LABEL[replacing.kind]} before it replaces the old one.`">
          <Input v-model="replacing.token" type="password" autocomplete="new-password" mono />
        </Field>
        <details class="text-xs text-fg-muted">
          <summary class="cursor-pointer">{{ replacing.kind === 'cloudflare' ? 'Permissions' : 'Scopes' }} the token needs</summary>
          <template v-if="replacing.kind === 'cloudflare'">
          <div v-for="pol in CF_POLICIES" :key="pol.title" class="mt-2">
            <p class="font-medium text-fg">{{ pol.title }}</p>
            <p>{{ pol.resource }}</p>
            <ul class="mt-0.5 space-y-0.5">
              <li v-for="x in pol.perms" :key="x.perm">
                <span class="font-mono text-fg">{{ x.group }} → {{ x.perm }} → {{ x.level }}</span> · {{ x.for }}
              </li>
            </ul>
          </div>
          </template>
          <ul v-else class="mt-2 space-y-0.5">
            <li v-for="s in SCOPES" :key="s.scope"><span class="font-mono text-fg">{{ s.scope }}</span> · {{ s.for }}</li>
          </ul>
        </details>
        <div class="flex gap-2">
          <Button type="submit" :disabled="!replacing.token" :loading="setToken.isPending.value">Replace</Button>
          <Button variant="ghost" @click="replacing = null">Cancel</Button>
        </div>
        <p v-if="setToken.error.value" class="text-sm text-bad">{{ errorMessage(setToken.error.value) }}</p>
      </form>
    </Card>

    <Card
      title="DNS zones"
      description="The base zone (your main domain) is where every deployment gets its hostnames. Add other domains you manage as custom zones; for a domain with no account here, the dashboard shows the record to add by hand."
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

  <Modal v-model:open="addingProvider" :title="`Add a ${KIND_LABEL[pForm.kind]} account`" wide>
    <form class="space-y-4" @submit.prevent="createProvider.mutate()">
      <Field label="Name" hint="How it's shown here, such as the account's name. It can be renamed later."><Input v-model="pForm.name" placeholder="Personal" /></Field>
      <div v-if="pForm.kind === 'cloudflare'" class="rounded-md border border-border bg-muted/40 p-3 text-sm">
        <p class="font-medium">Making the token</p>
        <p class="mt-1 text-fg-muted">
          In Cloudflare: My Profile → API Tokens → Create Token → <b>Create Custom Token</b>. A policy covers either zones or
          the account, so the token needs two: the zone permissions in the first, then <b>Add new policy</b> for the tunnel
          permission, which belongs to the account.
        </p>
        <div class="text-xs text-fg-muted">
          <div v-for="pol in CF_POLICIES" :key="pol.title" class="mt-2">
            <p class="font-medium text-fg">{{ pol.title }}</p>
            <p>{{ pol.resource }}</p>
            <ul class="mt-0.5 space-y-0.5">
              <li v-for="x in pol.perms" :key="x.perm">
                <span class="font-mono text-fg">{{ x.group }} → {{ x.perm }} → {{ x.level }}</span> · {{ x.for }}
              </li>
            </ul>
          </div>
        </div>
        <p class="mt-2 text-xs text-fg-muted">R2 backups will need another permission later; the token can be replaced then.</p>
      </div>
      <div v-else class="rounded-md border border-border bg-muted/40 p-3 text-sm">
        <p class="font-medium">Making the token</p>
        <p class="mt-1 text-fg-muted">
          In that DigitalOcean account (or team): API → Tokens → Generate New Token. Give it no expiry or a long one, pick
          <b>Custom Scopes</b> and tick these. DigitalOcean adds the ones they depend on by itself.
        </p>
        <ul class="mt-2 space-y-0.5 text-xs">
          <li v-for="s in SCOPES" :key="s.scope"><span class="font-mono">{{ s.scope }}</span> <span class="text-fg-muted">· {{ s.for }}</span></li>
        </ul>
        <p class="mt-2 text-xs text-fg-muted">
          Only listing things? The read scopes are enough; the dashboard then says what to add by hand in DigitalOcean. Full Access works too, but gives the dashboard more than it uses.
        </p>
      </div>
      <Field label="API token" :hint="`It's checked with ${KIND_LABEL[pForm.kind]} before saving, and encrypted at rest.`"><Input v-model="pForm.token" type="password" mono autocomplete="off" /></Field>
      <p v-if="createProvider.error.value" class="text-sm text-bad">{{ errorMessage(createProvider.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="addingProvider = false">Cancel</Button>
        <Button type="submit" :disabled="!pForm.name.trim() || !pForm.token.trim()" :loading="createProvider.isPending.value">Save</Button>
      </div>
    </form>
  </Modal>

  <Modal v-model:open="addingZone" title="Add a DNS zone">
    <form class="space-y-4" @submit.prevent="addZone.mutate()">
      <Field label="Account">
        <select v-model="zForm.providerId" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm">
          <option v-for="p in providers.data.value?.filter((x) => x.hasToken)" :key="p.id" :value="p.id">{{ p.name }} ({{ KIND_LABEL[p.kind] ?? p.kind }})</option>
        </select>
      </Field>
      <Field label="Domain" :hint="zoneHint">
        <Input v-model="zForm.domain" mono />
      </Field>
      <Field label="Role">
        <select v-model="zForm.role" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm">
          <option value="base" :disabled="hasBase">Base (deployment hostnames)</option>
          <option value="custom">Custom (another domain)</option>
        </select>
      </Field>
      <p v-if="addZone.error.value" class="text-sm text-bad">{{ errorMessage(addZone.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="addingZone = false">Cancel</Button>
        <Button type="submit" :loading="addZone.isPending.value">Add zone</Button>
      </div>
    </form>
  </Modal>

  <Modal v-model:open="removeOpen" :title="`Remove ${removingProvider?.name ?? ''}?`">
    <div v-if="usage.data.value" class="space-y-3 text-sm">
      <template v-if="inUse">
        <p>These use this account and will move to the one you pick:</p>
        <ul class="list-disc space-y-0.5 pl-5 text-fg-muted">
          <li v-if="usage.data.value.zones.length">DNS zones: {{ usage.data.value.zones.join(', ') }}</li>
          <li v-if="usage.data.value.servers.length">Servers: {{ usage.data.value.servers.join(', ') }}</li>
          <li v-if="usage.data.value.clusters.length">Clusters: {{ usage.data.value.clusters.join(', ') }}</li>
        </ul>
        <Field label="Move them to">
          <select v-model="moveTo" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm">
            <option v-for="o in others" :key="o.id" :value="o.id">{{ o.name }}</option>
          </select>
        </Field>
        <p v-if="!others.length" class="text-warn">Add the new account first, then remove this one.</p>
      </template>
      <p v-else class="text-fg-muted">Nothing uses this account.</p>
      <p class="text-fg-muted">Only the dashboard's copy of the token is deleted. Revoke the token in {{ KIND_LABEL[removingProvider?.kind ?? ''] ?? 'the provider' }} too.</p>
      <div class="flex gap-2">
        <Button variant="danger" :disabled="inUse && !moveTo" :loading="removeProvider.isPending.value" @click="removeProvider.mutate()">Remove account</Button>
        <Button variant="ghost" @click="removingProvider = null">Cancel</Button>
      </div>
      <p v-if="removeProvider.error.value" class="text-bad">{{ errorMessage(removeProvider.error.value) }}</p>
    </div>
  </Modal>
</template>
