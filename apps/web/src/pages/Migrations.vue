<script setup lang="ts">
// Clients still run by pm2 on old servers, and moving them one at a time onto a server the dashboard runs.
import {computed, reactive, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {ArrowRightLeft} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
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
function start(source: Source, app: App) {
  picking.value = {source, app}
  Object.assign(form, {codename: app.pm2Name.toLowerCase(), displayName: app.pm2Name.toUpperCase(), targetServerId: targets.value[0]?.id ?? ''})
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
    if (s && a && !a.migration && !s.notReady && a.apiHost && targets.value.length) start(s, a)
  },
  {immediate: true},
)
const selectClass = 'h-9 w-full rounded-md border border-border bg-panel px-2 text-sm outline-none focus:border-fg-muted'
</script>

<template>
  <PageHeader
    title="Migrations"
    description="Move clients off pm2 on the old servers, one at a time, onto a server the dashboard runs. The old backend keeps serving until you switch over, and the client keeps its database."
  />

  <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
  <p v-else-if="q.data.value && !q.data.value.sources.length" class="text-sm text-fg-muted">No server reports any pm2 apps.</p>
  <p v-if="q.data.value && !targets.length" class="mb-4 rounded-md border border-warn/40 bg-warn/8 p-3 text-sm">
    No server is ready to receive clients yet. Set one up (Docker, Caddy, Meilisearch) on its server page first.
  </p>

  <div class="space-y-6">
    <Card v-for="s in q.data.value?.sources" :key="s.id" :title="s.name" :description="`Agent ${s.agentVersion ?? 'unknown'}`" flush>
      <template #actions>
        <RouterLink :to="`/servers/${s.id}`" class="text-xs text-fg-muted underline">Server page</RouterLink>
      </template>
      <p v-if="s.notReady" class="border-b border-border bg-warn/8 px-4 py-2 text-sm">
        {{ s.notReady }} Reading the old settings and stopping the old backend at the switch both need it.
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
            <td class="px-4 py-2 font-mono text-xs">{{ a.pm2Name }}<span v-if="a.port" class="text-fg-muted"> :{{ a.port }}</span></td>
            <td class="px-3 py-2"><Badge :tone="a.status === 'online' ? 'ok' : 'warn'">{{ a.status }}</Badge></td>
            <td class="px-3 py-2 font-mono text-xs">{{ a.apiHost ?? '—' }}</td>
            <td class="px-3 py-2 font-mono text-xs">
              {{ a.adminHost ?? '—' }}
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
                :disabled="!!s.notReady || !a.apiHost || !targets.length"
                :title="!a.apiHost ? 'No nginx site sends traffic to this app, so its address is unknown' : ''"
                @click="start(s, a)"
              >
                <ArrowRightLeft class="size-3.5" />Migrate
              </Button>
            </td>
          </tr>
        </tbody>
      </table>
    </Card>
  </div>

  <Modal v-model:open="open" :title="`Migrate ${picking?.app.pm2Name}`" wide>
    <template v-if="picking">
      <p class="mb-3 text-sm text-fg-muted">
        This reads <span class="font-mono">{{ picking.app.cwd }}/.env</span> on {{ picking.source.name }} and creates the client on the server you
        pick, so you can review its settings. Nothing is deployed and nothing on {{ picking.source.name }} changes yet.
      </p>
      <form class="grid grid-cols-2 gap-3" @submit.prevent="prepare.mutate()">
        <Field label="Codename" hint="Used for the staging address and the client's page."><Input v-model="form.codename" mono autocomplete="off" /></Field>
        <Field label="Display name"><Input v-model="form.displayName" autocomplete="off" /></Field>
        <Field label="Move to" class="col-span-2">
          <select v-model="form.targetServerId" :class="selectClass">
            <option v-for="t in targets" :key="t.id" :value="t.id">{{ t.name }} ({{ t.publicIp }})</option>
          </select>
        </Field>
        <p class="col-span-2 text-xs text-fg-muted">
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
