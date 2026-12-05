<script setup lang="ts">
// Clients still run by pm2 on old servers, and moving them one at a time onto a server the dashboard runs.
import {computed, reactive, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {ArrowRightLeft} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {pm2ClientsOn} from '@/lib/pm2Clients'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import Modal from '@/components/ui/Modal.vue'

const router = useRouter()
const q = useQuery({queryKey: ['migrations.overview'], queryFn: () => trpc.migrations.overview.query(), refetchInterval: 30_000})
const targets = computed(() => q.data.value?.targets ?? [])

const STAGE: Record<string, {label: string; tone: 'ok' | 'warn' | 'neutral'}> = {
  review: {label: 'settings review', tone: 'warn'},
  staging: {label: 'testing on staging', tone: 'warn'},
  verified: {label: 'verified, ready to switch', tone: 'warn'},
  live: {label: 'migrated', tone: 'ok'},
}

type Source = NonNullable<typeof q.data.value>['sources'][number]
type App = Source['apps'][number]
const picking = ref<{source: Source; app: App} | null>(null)
const form = reactive({codename: '', displayName: '', targetServerId: ''})
const open = computed({
  get: () => !!picking.value,
  set: (v) => {
    if (!v) picking.value = null
  },
})
const isLocal = (s: Source) => s.kind === 'local'
/** Why an app can't be moved yet, or null. */
function blocked(s: Source, a: App) {
  if (s.notReady) return s.notReady
  if (a.windowsBlocked) return a.windowsBlocked
  if (isLocal(s)) return a.tunnel ? null : "No tunnel publishes this app's port. Add or take over its tunnel on the server's page first."
  if (!a.apiHost) return 'No nginx site sends traffic to this app, so its address is unknown'
  if (!targets.value.length) return 'No server is ready to receive clients yet'
  return null
}
function start(source: Source, app: App) {
  picking.value = {source, app}
  const name = isLocal(source) ? (app.tunnel ?? app.pm2Name) : app.pm2Name
  Object.assign(form, {
    codename: name.toLowerCase().replace(/[^a-z0-9-]/g, ''),
    displayName: source.name,
    targetServerId: isLocal(source) ? source.id : (targets.value[0]?.id ?? ''),
  })
  if (!isLocal(source)) form.displayName = app.pm2Name.toUpperCase()
  prepare.reset()
}
const prepare = useMutation({
  mutationFn: () =>
    trpc.migrations.prepare.mutate({
      sourceServerId: picking.value!.source.id,
      pm2Name: picking.value!.app.pm2Name,
      targetServerId: form.targetServerId,
      codename: form.codename.trim(),
      displayName: form.displayName.trim(),
    }),
  onSuccess: (r) => router.push({name: 'client', params: {codename: r.codename}}),
})
// Each pm2 app's found client (its page on the Clients list), per source server.
const discovery = useQuery({queryKey: ['dns.discovery'], queryFn: () => trpc.dns.discovery.query({fresh: false})})
function clientPageOf(serverId: string, pm2Names: string[], name: string) {
  const found = pm2ClientsOn(discovery.data.value?.result?.clients, serverId, pm2Names).get(name)
  return found?.length === 1 ? `/clients/found/${found[0]}` : null
}

// Opened from a pm2 client's page (?server=<id>&app=<pm2 name>): start that app's migration straight away.
const route = useRoute()
watch(
  () => q.data.value,
  (d) => {
    const server = route.query.server
    const app = route.query.app
    if (!d || typeof server !== 'string' || typeof app !== 'string') return
    const s = d.sources.find((x) => x.id === server)
    const a = s?.apps.find((x) => x.pm2Name === app)
    void router.replace({query: {}})
    if (s && a && !a.migration && !blocked(s, a)) start(s, a)
  },
  {immediate: true},
)
const selectClass = 'h-9 w-full rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted'
</script>

<template>
  <PageHeader
    title="Migrations"
    description="Move clients off pm2, one at a time: from the old cloud servers onto a server the dashboard runs, and on local servers into containers on the same machine. The old backend keeps serving until you switch over, and the client keeps its database."
  />

  <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
  <p v-else-if="q.data.value && !q.data.value.sources.length" class="text-sm text-fg-muted">No server reports any pm2 apps.</p>
  <p v-if="q.data.value && !targets.length && q.data.value.sources.some((s) => !isLocal(s))" class="mb-4 rounded-md border border-warn/40 bg-warn/8 p-3 text-sm">
    No cloud server is ready to receive clients yet. Set one up (Docker, Caddy, Meilisearch) on its server page first.
  </p>

  <div class="space-y-6">
    <Card v-for="s in q.data.value?.sources" :key="s.id" :title="s.name" :description="`${isLocal(s) ? 'Local server, clients move to containers on the same machine · ' : ''}Agent ${s.agentVersion ?? 'unknown'}`" flush>
      <template #actions>
        <RouterLink :to="`/servers/${s.id}`" class="text-xs text-fg-muted underline">Server page</RouterLink>
      </template>
      <p v-if="s.notReady" class="border-b border-border bg-warn/8 px-4 py-2 text-sm">
        {{ s.notReady }}
        {{ isLocal(s) ? 'The containers run on this machine, so it needs Docker, the local Caddy and Meilisearch set up on its server page.' : 'Reading the old settings and stopping the old backend at the switch both need it.' }}
      </p>
      <table class="w-full text-sm">
        <thead class="text-left text-xs text-fg-muted">
          <tr class="border-b border-border">
            <th class="px-4 py-2 font-medium">pm2 app</th>
            <th class="px-3 py-2 font-medium">Status</th>
            <th class="px-3 py-2 font-medium">API</th>
            <th class="px-3 py-2 font-medium">Admin</th>
            <th class="px-4 py-2" />
          </tr>
        </thead>
        <tbody>
          <tr v-for="a in s.apps" :key="a.pm2Name" class="border-b border-border last:border-0">
            <td class="px-4 py-2 font-mono text-xs">
              <RouterLink
                v-if="clientPageOf(s.id, s.apps.map((x) => x.pm2Name), a.pm2Name)"
                :to="clientPageOf(s.id, s.apps.map((x) => x.pm2Name), a.pm2Name)!"
                class="hover:underline"
                :title="`Open ${a.pm2Name}'s client page`"
                >{{ a.pm2Name }}</RouterLink
              ><template v-else>{{ a.pm2Name }}</template><span v-if="a.port" class="text-fg-muted"> :{{ a.port }}</span>
              <Badge v-if="a.windows" class="ml-1.5 font-sans">Windows</Badge>
            </td>
            <td class="px-3 py-2"><Badge :tone="a.status === 'online' ? 'ok' : 'warn'">{{ a.status }}</Badge></td>
            <td class="px-3 py-2 font-mono text-xs">{{ isLocal(s) ? (a.tunnel ? `${a.tunnel}api (tunnel)` : '—') : (a.apiHost ?? '—') }}</td>
            <td class="px-3 py-2 font-mono text-xs">
              {{ isLocal(s) ? (a.tunnel ? `${a.tunnel} (tunnel)` : '—') : (a.adminHost ?? '—') }}
              <div v-if="a.viaHost" class="text-fg-muted">+ {{ a.viaHost }}</div>
            </td>
            <td class="px-4 py-1.5 text-right whitespace-nowrap">
              <RouterLink v-if="a.migration" :to="`/clients/${a.migration.codename}`">
                <Badge :tone="STAGE[a.migration.stage]!.tone">{{ STAGE[a.migration.stage]!.label }}</Badge>
              </RouterLink>
              <Button
                v-else
                size="sm"
                variant="secondary"
                :disabled="!!blocked(s, a)"
                :title="blocked(s, a) ?? ''"
                @click="start(s, a)"
              >
                <ArrowRightLeft class="size-3.5" />{{ isLocal(s) ? 'Move to containers' : 'Migrate' }}
              </Button>
            </td>
          </tr>
        </tbody>
      </table>
    </Card>
  </div>

  <Modal v-model:open="open" :title="`Migrate ${picking?.app.pm2Name}`" wide>
    <template v-if="picking">
      <p v-if="isLocal(picking.source)" class="mb-3 text-sm text-fg-muted">
        This reads <span class="font-mono">{{ picking.app.cwd }}/.env</span> on {{ picking.source.name }} and creates the client there, so you can
        review its settings. Its containers will run on the same machine, published through the tunnel
        <span class="font-mono">{{ picking.app.tunnel }}</span>. Nothing is deployed and nothing changes yet.
      </p>
      <p v-else class="mb-3 text-sm text-fg-muted">
        This reads <span class="font-mono">{{ picking.app.cwd }}/.env</span> on {{ picking.source.name }} and creates the client on the server you
        pick, so you can review its settings. Nothing is deployed and nothing on {{ picking.source.name }} changes yet.
      </p>
      <form class="grid grid-cols-2 gap-3" @submit.prevent="prepare.mutate()">
        <Field label="Codename" hint="Used for the staging address and the client's page."><Input v-model="form.codename" mono autocomplete="off" /></Field>
        <Field label="Display name"><Input v-model="form.displayName" autocomplete="off" /></Field>
        <Field v-if="!isLocal(picking.source)" label="Move to" class="col-span-2">
          <select v-model="form.targetServerId" :class="selectClass">
            <option v-for="t in targets" :key="t.id" :value="t.id">{{ t.name }} ({{ t.publicIp }})</option>
          </select>
        </Field>
        <p v-if="isLocal(picking.source)" class="col-span-2 text-xs text-fg-muted">
          Staging will be at <span class="font-mono">{{ picking.app.tunnel }}staging</span> (and its API) while
          <span class="font-mono">{{ picking.app.tunnel }}</span> stays on pm2 until you switch over.
        </p>
        <p v-else class="col-span-2 text-xs text-fg-muted">
          Staging will be at <span class="font-mono">api.{{ form.codename }}staging…</span> while
          <span class="font-mono">{{ picking.app.apiHost }}</span> stays on {{ picking.source.name }} until you switch over.
        </p>
        <div class="col-span-2 flex gap-2">
          <Button type="submit" :disabled="!form.codename || !form.displayName || !form.targetServerId" :loading="prepare.isPending.value">Read settings</Button>
          <Button type="button" variant="ghost" @click="picking = null">Cancel</Button>
        </div>
        <p v-if="prepare.error.value" class="col-span-2 text-sm text-bad">{{ errorMessage(prepare.error.value) }}</p>
      </form>
    </template>
  </Modal>
</template>
