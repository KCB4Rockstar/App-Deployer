<script setup lang="ts">
// Every change made through the dashboard, filterable by who, what and when, with a CSV export of what's shown.
import {computed, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useInfiniteQuery, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Download} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {dateTime} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import Card from '@/components/ui/Card.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'

const route = useRoute()
const router = useRouter()
const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const actor = ref(q('actor'))
const action = ref(q('action'))
const range = ref(q('range') || 'all')
const typed = ref(q('q'))
const search = ref(typed.value)
let timer: ReturnType<typeof setTimeout> | undefined
watch(typed, (v) => {
  clearTimeout(timer)
  timer = setTimeout(() => (search.value = v.trim()), 300)
})
watch([actor, action, range, search], () =>
  router.replace({query: Object.fromEntries(Object.entries({actor: actor.value, action: action.value, range: range.value === 'all' ? '' : range.value, q: search.value}).filter(([, v]) => v))}),
)

const facets = useQuery({queryKey: ['auditLog.facets'], queryFn: () => trpc.auditLog.facets.query()})
/** Action groups (deployment, backup...) then each action. */
const groups = computed(() => [...new Set((facets.data.value?.actions ?? []).map((a) => a.split('.')[0]!))].sort())
const filters = computed(() => {
  const days = {'24h': 1, '7d': 7, '30d': 30, '90d': 90}[range.value]
  return {
    actor: actor.value || undefined,
    action: action.value || undefined,
    search: search.value,
    from: days ? new Date(Date.now() - days * 86400_000).toISOString() : undefined,
  }
})
const log = useInfiniteQuery({
  queryKey: computed(() => ['auditLog.list', filters.value]),
  queryFn: ({pageParam}) => trpc.auditLog.list.query({...filters.value, before: pageParam ?? undefined}),
  initialPageParam: null as string | null,
  getNextPageParam: (last) => (last.hasMore ? new Date(last.items.at(-1)!.at).toISOString() : null),
})
const items = computed(() => log.data.value?.pages.flatMap((p) => p.items) ?? [])
const filtered = computed(() => !!(actor.value || action.value || range.value !== 'all' || search.value))
function reset() {
  actor.value = ''
  action.value = ''
  range.value = 'all'
  typed.value = ''
  search.value = ''
}

const qc = useQueryClient()
const exporting = ref(false)
const exportError = ref('')
async function exportCsv() {
  exporting.value = true
  exportError.value = ''
  try {
    const rows = await qc.fetchQuery({queryKey: ['auditLog.export', filters.value], queryFn: () => trpc.auditLog.export.query(filters.value)})
    const cell = (v: unknown) => {
      const s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v)
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const csv = [
      ['when (UTC)', 'who', 'action', 'target', 'details', 'ip'].join(','),
      ...rows.map((r) => [new Date(r.at).toISOString(), r.actorLabel, r.action, r.target, r.details, r.ip].map(cell).join(',')),
    ].join('\n')
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([csv], {type: 'text/csv'}))
    a.download = `app-deployer-audit-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(a.href)
  } catch (e) {
    exportError.value = errorMessage(e)
  } finally {
    exporting.value = false
  }
}
const open = ref<string | null>(null)
const selectClass = 'h-8 rounded-md border border-border bg-panel px-2 text-xs'
</script>

<template>
  <PageHeader title="Audit log" description="Every change made through the dashboard. Secret values are never recorded.">
    <Button variant="secondary" :loading="exporting" @click="exportCsv"><Download class="size-4" />Export CSV</Button>
  </PageHeader>

  <div class="mb-3 flex flex-wrap items-center gap-2">
    <select v-model="actor" :class="selectClass" aria-label="Who">
      <option value="">Anyone</option>
      <option v-for="a in facets.data.value?.actors ?? []" :key="a" :value="a">{{ a }}</option>
    </select>
    <select v-model="action" :class="selectClass" aria-label="Action">
      <option value="">Any action</option>
      <optgroup v-for="g in groups" :key="g" :label="g">
        <option :value="g">all {{ g }} actions</option>
        <option v-for="a in (facets.data.value?.actions ?? []).filter((x) => x.startsWith(g + '.'))" :key="a" :value="a">{{ a }}</option>
      </optgroup>
    </select>
    <select v-model="range" :class="selectClass" aria-label="When">
      <option value="all">Any time</option>
      <option value="24h">Last 24 hours</option>
      <option value="7d">Last 7 days</option>
      <option value="30d">Last 30 days</option>
      <option value="90d">Last 90 days</option>
    </select>
    <Input v-model="typed" placeholder="Deployment, server, version, task…" class="h-8 w-56 text-xs" />
    <Button v-if="filtered" size="sm" variant="ghost" @click="reset">Clear filters</Button>
    <span v-if="exportError" class="text-xs text-bad">{{ exportError }}</span>
  </div>

  <Card flush>
    <p v-if="log.error.value" class="px-4 py-6 text-sm text-bad">{{ errorMessage(log.error.value) }}</p>
    <p v-else-if="log.isLoading.value" class="px-4 py-6 text-sm text-fg-muted">Loading…</p>
    <p v-else-if="!items.length" class="px-4 py-6 text-sm text-fg-muted">{{ filtered ? 'Nothing matches these filters.' : 'Nothing yet.' }}</p>
    <table v-else class="w-full text-sm">
      <thead class="border-b border-border text-left text-xs text-fg-muted">
        <tr>
          <th class="px-4 py-2 font-medium">When</th>
          <th class="px-4 py-2 font-medium">Who</th>
          <th class="px-4 py-2 font-medium">Action</th>
          <th class="px-4 py-2 font-medium">Details</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="e in items" :key="e.id" class="cursor-pointer border-b border-border align-top last:border-0 hover:bg-muted/50" @click="open = open === e.id ? null : e.id">
          <td class="px-4 py-2 text-xs whitespace-nowrap text-fg-muted">{{ dateTime(e.at) }}</td>
          <td class="px-4 py-2 text-xs">{{ e.actorLabel }}</td>
          <td class="px-4 py-2 font-mono text-xs">{{ e.action }}</td>
          <td class="px-4 py-2 font-mono text-xs text-fg-muted">
            <span v-if="e.target" class="mr-2">{{ e.target }}</span>
            <pre v-if="open === e.id && e.details" class="mt-1 whitespace-pre-wrap">{{ JSON.stringify(e.details, null, 2) }}</pre>
            <span v-else-if="e.details" class="line-clamp-1 break-all">{{ JSON.stringify(e.details) }}</span>
            <p v-if="open === e.id && e.ip" class="mt-1">from {{ e.ip }}</p>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-if="log.hasNextPage.value" class="border-t border-border p-3 text-center">
      <Button size="sm" variant="secondary" :loading="log.isFetchingNextPage.value" @click="log.fetchNextPage()">Load older</Button>
    </div>
  </Card>
</template>
