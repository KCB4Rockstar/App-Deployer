<script setup lang="ts">
// Every alert: what's going on now, and the history, filtered by state, type, time and text, grouped by day.
import {computed, ref, watch} from 'vue'
import {useInfiniteQuery, useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {ChevronDown, ChevronRight, Search} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, dateTime, duration} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import BrowserNotifications from '@/components/BrowserNotifications.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'

type Status = 'all' | 'firing' | 'resolved' | 'event'
type Kind = 'client_down' | 'disk' | 'server_offline' | 'task_failed' | 'crash_loop' | 'new_error' | 'test'
const KINDS: {key: Kind; label: string}[] = [
  {key: 'client_down', label: 'Deployment down'},
  {key: 'disk', label: 'Disk'},
  {key: 'server_offline', label: 'Server offline'},
  {key: 'task_failed', label: 'Task failed'},
  {key: 'crash_loop', label: 'Crash loop'},
  {key: 'new_error', label: 'New error'},
  {key: 'test', label: 'Test'},
]
const KIND_LABEL = Object.fromEntries(KINDS.map((k) => [k.key, k.label])) as Record<Kind, string>

const status = ref<Status>('all')
const kinds = ref<Kind[]>([])
const range = ref<'24h' | '7d' | '30d' | 'all'>('7d')
const typed = ref('')
const search = ref('')
let timer: ReturnType<typeof setTimeout> | undefined
watch(typed, (v) => {
  clearTimeout(timer)
  timer = setTimeout(() => (search.value = v.trim()), 300)
})
const toggleKind = (k: Kind) => (kinds.value = kinds.value.includes(k) ? kinds.value.filter((x) => x !== k) : [...kinds.value, k])
const filtered = computed(() => status.value !== 'all' || kinds.value.length > 0 || range.value !== '7d' || !!search.value)
function reset() {
  status.value = 'all'
  kinds.value = []
  range.value = '7d'
  typed.value = ''
  search.value = ''
}

const settings = useQuery({queryKey: ['alerts.settings'], queryFn: () => trpc.alerts.settings.query()})
const firing = useQuery({queryKey: ['alerts.firing'], queryFn: () => trpc.alerts.firing.query(), refetchInterval: 30_000})
const list = useInfiniteQuery({
  queryKey: computed(() => ['alerts.list', status.value, kinds.value, range.value, search.value]),
  queryFn: ({pageParam}) =>
    trpc.alerts.list.query({status: status.value, kinds: kinds.value, range: range.value, search: search.value, before: pageParam ?? undefined}),
  initialPageParam: null as string | null,
  getNextPageParam: (last) => (last.hasMore ? new Date(last.items.at(-1)!.startedAt).toISOString() : null),
  refetchInterval: 60_000,
})
const items = computed(() => list.data.value?.pages.flatMap((p) => p.items) ?? [])
const counts = computed(() => list.data.value?.pages[0]?.counts)
const STATUSES: {key: Status; label: string}[] = [
  {key: 'all', label: 'All'},
  {key: 'firing', label: 'Ongoing'},
  {key: 'resolved', label: 'Resolved'},
  {key: 'event', label: 'One-off'},
]

/** The list split into days, newest first. */
const days = computed(() => {
  const out: {day: string; items: typeof items.value}[] = []
  for (const a of items.value) {
    const day = new Date(a.startedAt).toLocaleDateString(undefined, {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'})
    const last = out.at(-1)
    if (last?.day === day) last.items.push(a)
    else out.push({day, items: [a]})
  }
  return out
})

const open = ref(new Set<string>())
const toggle = (id: string) => {
  const s = new Set(open.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  open.value = s
}
const lasted = (a: {startedAt: string | Date; resolvedAt: string | Date | null}) =>
  a.resolvedAt ? duration((new Date(a.resolvedAt).getTime() - new Date(a.startedAt).getTime()) / 1000) : null
const time = (d: string | Date) => new Date(d).toLocaleTimeString(undefined, {hour: 'numeric', minute: '2-digit'})

// Closing an ongoing alert by hand, for something left that way on purpose: it stays quiet until it's seen fixed.
const qc = useQueryClient()
const dismiss = useMutation({
  mutationFn: (id: string) => trpc.alerts.dismiss.mutate({id}),
  onSettled: () => Promise.all([qc.invalidateQueries({queryKey: ['alerts.firing']}), qc.invalidateQueries({queryKey: ['alerts.list']})]),
})
</script>

<template>
  <PageHeader title="Alerts" description="Problems the dashboard noticed, and failed tasks. Channels and which alerts are sent are in Settings → Alerts.">
    <RouterLink :to="{name: 'settings', params: {tab: 'alerts'}}"><Button variant="secondary">Alert settings</Button></RouterLink>
  </PageHeader>

  <p v-if="settings.data.value && !settings.data.value.enabled" class="mb-4 rounded-md border border-warn/40 bg-warn/8 px-3 py-2 text-sm">
    Alerts are off, so nothing new is being checked or sent.
    <RouterLink :to="{name: 'settings', params: {tab: 'alerts'}}" class="underline">Turn them on</RouterLink>
  </p>

  <div class="mb-6 rounded-lg border border-border bg-panel px-4 py-3"><BrowserNotifications compact /></div>

  <Card v-if="firing.data.value?.length" title="Going on now" class="mb-6" flush>
    <ul class="divide-y divide-border">
      <li v-for="a in firing.data.value" :key="a.id" class="flex flex-wrap items-center gap-2 px-4 py-2.5 text-sm">
        <Badge tone="bad">{{ KIND_LABEL[a.kind] }}</Badge>
        <RouterLink v-if="a.link" :to="a.link" class="font-medium hover:underline">{{ a.title }}</RouterLink>
        <span v-else class="font-medium">{{ a.title }}</span>
        <span class="text-xs text-fg-muted">for {{ duration((Date.now() - new Date(a.startedAt).getTime()) / 1000) }}, since {{ dateTime(a.startedAt) }}</span>
        <Button
          size="sm"
          variant="secondary"
          class="ml-auto"
          :loading="dismiss.isPending.value && dismiss.variables.value === a.id"
          title="Close it without it being fixed, e.g. a pm2 app you stopped on purpose. It won't be raised again until the check has seen it fixed."
          @click="dismiss.mutate(a.id)"
        >
          Close
        </Button>
        <p v-if="a.detail" class="w-full text-xs whitespace-pre-line text-fg-muted">{{ a.detail }}</p>
      </li>
    </ul>
    <p v-if="dismiss.error.value" class="border-t border-border px-4 py-2 text-xs text-bad">{{ errorMessage(dismiss.error.value) }}</p>
    <p class="border-t border-border px-4 py-2 text-xs text-fg-muted">
      Close one that's that way on purpose: it stays quiet until its check sees it fixed, and can be raised again after that.
    </p>
  </Card>

  <!-- Filters: one row above the list. -->
  <div class="mb-3 flex flex-wrap items-center gap-2">
    <div class="flex rounded-md border border-border p-0.5 text-xs" role="group" aria-label="State">
      <button
        v-for="s in STATUSES"
        :key="s.key"
        type="button"
        :aria-pressed="status === s.key"
        :class="['rounded px-2.5 py-1', status === s.key ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']"
        @click="status = s.key"
      >
        {{ s.label }}<span v-if="counts" class="tabular ml-1 text-fg-muted">{{ counts[s.key] }}</span>
      </button>
    </div>
    <div class="flex flex-wrap gap-1" role="group" aria-label="Type">
      <button
        v-for="k in KINDS"
        :key="k.key"
        type="button"
        :aria-pressed="kinds.includes(k.key)"
        :class="['rounded-md border px-2 py-1 text-xs', kinds.includes(k.key) ? 'border-fg bg-muted font-medium' : 'border-border text-fg-muted hover:text-fg']"
        @click="toggleKind(k.key)"
      >
        {{ k.label }}
      </button>
    </div>
    <select v-model="range" class="h-8 rounded-md border border-border bg-panel px-2 text-xs" aria-label="Time range">
      <option value="24h">Last 24 hours</option>
      <option value="7d">Last 7 days</option>
      <option value="30d">Last 30 days</option>
      <option value="all">All time</option>
    </select>
    <div class="relative ml-auto w-56">
      <Search class="pointer-events-none absolute top-2.5 left-2 size-3.5 text-fg-muted" />
      <Input v-model="typed" placeholder="Deployment, server, error…" class="h-8 pl-7 text-xs" />
    </div>
    <Button v-if="filtered" size="sm" variant="ghost" @click="reset">Clear filters</Button>
  </div>

  <Card flush>
    <p v-if="list.isLoading.value" class="px-4 py-6 text-sm text-fg-muted">Loading…</p>
    <p v-else-if="!items.length" class="px-4 py-6 text-sm text-fg-muted">{{ filtered ? 'No alerts match these filters.' : 'No alerts in the last 7 days.' }}</p>
    <div v-for="d in days" :key="d.day">
      <p class="sticky top-0 border-b border-border bg-muted/60 px-4 py-1.5 text-xs font-medium text-fg-muted">{{ d.day }}</p>
      <ul class="divide-y divide-border">
        <li v-for="a in d.items" :key="a.id">
          <button type="button" class="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted/50" :aria-expanded="open.has(a.id)" @click="toggle(a.id)">
            <component :is="open.has(a.id) ? ChevronDown : ChevronRight" class="size-3.5 shrink-0 text-fg-muted" />
            <span class="tabular w-16 shrink-0 text-xs text-fg-muted">{{ time(a.startedAt) }}</span>
            <Badge :tone="a.status === 'firing' ? 'bad' : a.status === 'resolved' ? 'ok' : a.kind === 'test' ? 'neutral' : 'warn'" class="shrink-0">
              {{ a.status === 'firing' ? 'ongoing' : a.dismissedBy ? 'closed' : a.status === 'resolved' ? 'resolved' : 'one-off' }}
            </Badge>
            <span class="w-24 shrink-0 text-xs text-fg-muted">{{ KIND_LABEL[a.kind] }}</span>
            <span class="min-w-0 flex-1 truncate">{{ a.title }}</span>
            <span v-if="lasted(a) && a.status === 'resolved'" class="shrink-0 text-xs text-fg-muted">lasted {{ lasted(a) }}</span>
            <span v-if="a.deliveries.some((x) => !x.ok)" class="shrink-0 text-xs text-bad">not delivered</span>
          </button>
          <div v-if="open.has(a.id)" class="space-y-2 border-t border-border bg-muted/30 px-4 py-3 pl-12 text-xs">
            <p v-if="a.detail" class="whitespace-pre-line">{{ a.detail }}</p>
            <p class="text-fg-muted">
              Started {{ dateTime(a.startedAt) }} ({{ ago(a.startedAt) }})<template v-if="a.status === 'resolved' && a.resolvedAt">, {{ a.dismissedBy ? `closed by hand by ${a.dismissedBy}` : 'cleared' }} {{ dateTime(a.resolvedAt) }}</template><template v-if="a.muted">; quiet until it's seen fixed</template>
            </p>
            <p v-if="a.deliveries.length" class="flex flex-wrap gap-3">
              <span v-for="x in a.deliveries" :key="x.channel" :class="x.ok ? 'text-ok' : 'text-bad'">{{ x.channel }}: {{ x.ok ? 'sent' : x.error }}</span>
            </p>
            <p v-else class="text-fg-muted">Not sent to any channel.</p>
            <RouterLink v-if="a.link" :to="a.link" class="inline-block underline">Open {{ a.link.startsWith('/deployments') || a.link.startsWith('/clients') ? 'the deployment' : a.link.startsWith('/servers') ? 'the server' : 'it' }}</RouterLink>
          </div>
        </li>
      </ul>
    </div>
    <div v-if="list.hasNextPage.value" class="border-t border-border p-3 text-center">
      <Button size="sm" variant="secondary" :loading="list.isFetchingNextPage.value" @click="list.fetchNextPage()">Load older alerts</Button>
    </div>
  </Card>
</template>
