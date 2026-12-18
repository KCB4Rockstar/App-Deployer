<script setup lang="ts">
// Every client on every server, with the memory, disk and database each takes now, how that changed over the range,
// and a trend line. Sorted by any column; a row opens its graphs. Figures are recorded every 5 minutes while the
// dashboard runs, from what each server's Clients card shows.
import {computed, ref} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {ChevronDown, ChevronRight, ArrowDown, ArrowUp} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Input from '@/components/ui/Input.vue'
import AreaChart from '@/components/ui/AreaChart.vue'
import Sparkline from '@/components/ui/Sparkline.vue'

const props = defineProps<{hours: 6 | 24 | 168 | 720}>()
const q = useQuery({
  queryKey: computed(() => ['metrics.clients', props.hours]),
  queryFn: () => trpc.metrics.clients.query({hours: props.hours}),
  refetchInterval: 5 * 60_000,
})

type Row = NonNullable<typeof q.data.value>[number]
type Metric = 'memoryBytes' | 'diskBytes' | 'databaseBytes'
const METRICS: {key: Metric; label: string}[] = [
  {key: 'memoryBytes', label: 'Memory'},
  {key: 'diskBytes', label: 'Disk'},
  {key: 'databaseBytes', label: 'Database'},
]

const resources = useQuery({queryKey: ['metrics.resources'], queryFn: () => trpc.metrics.resources.query()})

const search = ref('')
const where = ref<'all' | 'droplet' | 'local'>('all')
/** A server's id, or '' for all. */
const server = ref('')
/** A cluster's id, 'local' for a server's own Postgres, or '' for all. */
const cluster = ref('')
const serverOptions = computed(() =>
  (resources.data.value?.servers ?? []).filter((s) => where.value === 'all' || (where.value === 'local' ? s.kind === 'local' : s.kind !== 'local')),
)
const filtered = computed(() => !!(search.value.trim() || where.value !== 'all' || server.value || cluster.value))
function clearFilters() {
  search.value = ''
  where.value = 'all'
  server.value = ''
  cluster.value = ''
}
const selectClass = 'h-8 max-w-44 rounded-md border border-border bg-panel px-2 text-xs'
const sortBy = ref<'name' | 'server' | Metric>('memoryBytes')
const desc = ref(true)
const open = ref<string | null>(null)

const keyOf = (r: Row) => `${r.serverId}|${r.kind}|${r.pm2Name ?? r.codename ?? r.displayName}`
const nameOf = (r: Row) => r.codename ?? r.displayName
const series = (r: Row, k: Metric) => r.history.filter((h) => typeof h[k] === 'number').map((h) => ({at: h.at, value: h[k] as number}))
/** How much a figure changed from the first sample in the range to now. */
function change(r: Row, k: Metric) {
  const first = r.history.find((h) => typeof h[k] === 'number')?.[k]
  const now = r[k]
  return typeof first === 'number' && typeof now === 'number' ? now - first : null
}
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : '±'}${bytes(Math.abs(n))}`

const rows = computed(() => {
  const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const list = (q.data.value ?? []).filter(
    (r) =>
      (where.value === 'all' || (where.value === 'local' ? r.serverKind === 'local' : r.serverKind !== 'local')) &&
      (!server.value || r.serverId === server.value) &&
      (!cluster.value || (cluster.value === 'local' ? r.localDatabase : r.clusterId === cluster.value)) &&
      words.every((w) => `${nameOf(r)} ${r.displayName} ${r.serverName} ${r.pm2Name ?? ''}`.toLowerCase().includes(w)),
  )
  const dir = desc.value ? -1 : 1
  return list.sort((a, b) => {
    if (sortBy.value === 'name') return dir * nameOf(a).localeCompare(nameOf(b))
    if (sortBy.value === 'server') return dir * a.serverName.localeCompare(b.serverName) || nameOf(a).localeCompare(nameOf(b))
    // Clients with no figure go last, whichever way it's sorted.
    const x = a[sortBy.value]
    const y = b[sortBy.value]
    if (x === null && y === null) return nameOf(a).localeCompare(nameOf(b))
    if (x === null) return 1
    if (y === null) return -1
    return dir * (x - y)
  })
})
const total = (k: Metric) => {
  const xs = rows.value.map((r) => r[k]).filter((n): n is number => typeof n === 'number')
  return xs.length ? xs.reduce((a, b) => a + b, 0) : null
}
function sort(k: typeof sortBy.value) {
  if (sortBy.value === k) desc.value = !desc.value
  else {
    sortBy.value = k
    desc.value = k !== 'name' && k !== 'server'
  }
}
const ariaSort = (k: typeof sortBy.value) => (sortBy.value === k ? (desc.value ? 'descending' : 'ascending') : 'none')
const link = (r: Row) => (r.codename ? `/deployments/${r.codename}` : `/servers/${r.serverId}`)
</script>

<template>
  <Card
    title="Deployments"
    description="What each deployment takes now (memory, its own files on disk, its database), how that changed over the range, and the trend. Open a row for its graphs."
    flush
    scroll
  >
    <div class="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <div class="flex rounded-md border border-border p-0.5 text-xs" role="group" aria-label="Which servers">
          <button
            v-for="o in [{v: 'all', l: 'All'}, {v: 'droplet', l: 'Cloud'}, {v: 'local', l: 'Local'}] as const"
            :key="o.v"
            type="button"
            :aria-pressed="where === o.v"
            :class="['rounded px-2.5 py-1', where === o.v ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']"
            @click="
              where = o.v;
              if (server && !serverOptions.some((s) => s.id === server)) server = ''
            "
          >
            {{ o.l }}
          </button>
        </div>
        <select v-model="server" :class="selectClass" aria-label="Server">
          <option value="">All servers</option>
          <option v-for="s in serverOptions" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
        <select v-model="cluster" :class="selectClass" aria-label="Database cluster">
          <option value="">All databases</option>
          <option v-for="c in resources.data.value?.clusters ?? []" :key="c.id" :value="c.id">{{ c.name }}</option>
          <option value="local">A server's own Postgres</option>
        </select>
        <div class="w-48"><Input v-model="search" placeholder="Search deployments or servers" /></div>
        <button v-if="filtered" type="button" class="text-xs text-fg-muted hover:text-fg" @click="clearFilters">Clear</button>
    </div>

    <p v-if="q.error.value" class="px-4 py-3 text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <p v-else-if="q.isPending.value" class="px-4 py-3 text-sm text-fg-muted">Reading every server's deployments…</p>
    <table v-else class="w-full min-w-[60rem] text-sm">
      <thead class="border-b border-border text-left text-xs text-fg-muted">
        <tr>
          <th class="w-8"></th>
          <th class="px-2 py-2 font-medium" :aria-sort="ariaSort('name')">
            <button type="button" class="inline-flex items-center gap-1 hover:text-fg" @click="sort('name')">
              Deployment <component :is="desc ? ArrowDown : ArrowUp" v-if="sortBy === 'name'" class="size-3" />
            </button>
          </th>
          <th class="px-2 py-2 font-medium" :aria-sort="ariaSort('server')">
            <button type="button" class="inline-flex items-center gap-1 hover:text-fg" @click="sort('server')">
              Server <component :is="desc ? ArrowDown : ArrowUp" v-if="sortBy === 'server'" class="size-3" />
            </button>
          </th>
          <th v-for="m in METRICS" :key="m.key" class="px-4 py-2 text-right font-medium" :aria-sort="ariaSort(m.key)">
            <button type="button" class="inline-flex items-center gap-1 hover:text-fg" @click="sort(m.key)">
              <component :is="desc ? ArrowDown : ArrowUp" v-if="sortBy === m.key" class="size-3" /> {{ m.label }}
            </button>
          </th>
        </tr>
      </thead>
      <tbody>
        <template v-for="r in rows" :key="keyOf(r)">
          <tr class="cursor-pointer border-b border-border hover:bg-muted/40" :aria-expanded="open === keyOf(r)" @click="open = open === keyOf(r) ? null : keyOf(r)">
            <td class="pl-3 text-fg-muted">
              <ChevronDown v-if="open === keyOf(r)" class="size-4" /><ChevronRight v-else class="size-4" />
            </td>
            <td class="px-2 py-2">
              <RouterLink :to="link(r)" class="font-medium hover:underline" @click.stop>{{ nameOf(r) }}</RouterLink>
              <Badge v-if="r.kind === 'pm2'" class="ml-1">pm2</Badge>
              <span v-if="r.codename && r.displayName !== r.codename && r.kind === 'containers'" class="ml-1 text-xs text-fg-muted">{{ r.displayName }}</span>
            </td>
            <td class="max-w-56 px-2 py-2">
              <RouterLink :to="`/servers/${r.serverId}`" class="hover:underline" @click.stop>{{ r.serverName }}</RouterLink>
              <span v-if="r.serverKind === 'local'" class="ml-1 text-xs text-fg-muted">local</span>
            </td>
            <td v-for="m in METRICS" :key="m.key" class="px-4 py-2" :title="m.key === 'diskBytes' ? (r.note ?? '') : ''">
              <div class="flex items-center justify-end gap-3">
                <div class="min-w-[4.5rem] text-right whitespace-nowrap">
                  <div class="tabular">{{ bytes(r[m.key]) }}</div>
                  <div v-if="change(r, m.key) !== null" class="tabular text-[11px] text-fg-muted">{{ signed(change(r, m.key)!) }}</div>
                </div>
                <Sparkline :points="series(r, m.key)" :format="bytes" :width="72" />
              </div>
            </td>
          </tr>
          <tr v-if="open === keyOf(r)" class="border-b border-border bg-muted/20">
            <td></td>
            <td colspan="5" class="px-2 py-4">
              <div class="grid gap-6 md:grid-cols-3">
                <div v-for="m in METRICS" :key="m.key">
                  <div class="mb-2 flex justify-between text-xs">
                    <span class="font-medium">{{ m.label }}</span>
                    <span class="tabular text-fg-muted">{{ bytes(r[m.key]) }} now</span>
                  </div>
                  <AreaChart :points="series(r, m.key)" :format="bytes" :label="`${nameOf(r)} ${m.label.toLowerCase()}`" :height="100" />
                </div>
              </div>
              <p v-if="r.note" class="mt-3 text-xs text-fg-muted">{{ r.note }}</p>
            </td>
          </tr>
        </template>
        <tr v-if="!rows.length">
          <td colspan="6" class="px-4 py-3 text-sm text-fg-muted">{{ filtered ? 'No deployment matches these filters.' : 'No deployments reported yet.' }}</td>
        </tr>
      </tbody>
      <tfoot v-if="rows.length > 1" class="border-t border-border text-xs font-medium">
        <tr>
          <td></td>
          <td class="px-2 py-2" colspan="2">{{ rows.length }} deployment{{ rows.length === 1 ? '' : 's' }}</td>
          <td v-for="m in METRICS" :key="m.key" class="tabular px-4 py-2 text-right">
            <span class="mr-[84px] whitespace-nowrap">{{ bytes(total(m.key)) }}</span>
          </td>
        </tr>
      </tfoot>
    </table>
  </Card>
</template>
