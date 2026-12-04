<script setup lang="ts">
// A backend's error history: crashes, restarts, errors from its log and slow queries, filtered by type, time and
// text, grouped by day. Used on the Errors page (everything) and on a client, server or cluster page (just that one).
import {computed, ref, watch} from 'vue'
import {useInfiniteQuery, useMutation, useQueryClient} from '@tanstack/vue-query'
import {ChevronDown, ChevronRight, Search} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, dateTime} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'

const props = defineProps<{client?: string; serverId?: string; clusterId?: string; /** Hide where it happened when it's always the same place. */ fixed?: boolean; /** Scroll inside its card (on a page with other sections). */ scroll?: boolean}>()

type Kind = 'crash' | 'restart' | 'unhealthy' | 'error' | 'syntax' | 'db_error' | 'unhandled' | 'slow_query'
const KINDS: {key: Kind; label: string; tone: 'bad' | 'warn' | 'neutral'}[] = [
  {key: 'crash', label: 'Crash', tone: 'bad'},
  {key: 'syntax', label: 'Syntax error', tone: 'bad'},
  {key: 'error', label: 'Error', tone: 'warn'},
  {key: 'db_error', label: 'Database error', tone: 'warn'},
  {key: 'unhandled', label: 'Unhandled rejection', tone: 'warn'},
  {key: 'restart', label: 'Restart', tone: 'warn'},
  {key: 'unhealthy', label: 'Unhealthy', tone: 'warn'},
  {key: 'slow_query', label: 'Slow query', tone: 'neutral'},
]
const KIND = Object.fromEntries(KINDS.map((k) => [k.key, k])) as Record<Kind, (typeof KINDS)[number]>

const status = ref<'open' | 'resolved' | 'muted'>('open')
const kinds = ref<Kind[]>([])
const range = ref<'24h' | '7d' | '30d'>('7d')
const typed = ref('')
const search = ref('')
let timer: ReturnType<typeof setTimeout> | undefined
watch(typed, (v) => {
  clearTimeout(timer)
  timer = setTimeout(() => (search.value = v.trim()), 300)
})
const toggleKind = (k: Kind) => (kinds.value = kinds.value.includes(k) ? kinds.value.filter((x) => x !== k) : [...kinds.value, k])
const filtered = computed(() => kinds.value.length > 0 || range.value !== '7d' || !!search.value)
function reset() {
  kinds.value = []
  range.value = '7d'
  typed.value = ''
  search.value = ''
}

const list = useInfiniteQuery({
  queryKey: computed(() => ['errors.list', props.client, props.serverId, props.clusterId, kinds.value, range.value, search.value, status.value]),
  queryFn: ({pageParam}) =>
    trpc.errors.list.query({
      client: props.client,
      serverId: props.serverId,
      clusterId: props.clusterId,
      kinds: kinds.value,
      range: range.value,
      search: search.value,
      before: pageParam ?? undefined,
      status: status.value,
    }),
  initialPageParam: null as string | null,
  getNextPageParam: (last) => (last.hasMore ? new Date(last.items.at(-1)!.lastAt).toISOString() : null),
  refetchInterval: 60_000,
})
const items = computed(() => list.data.value?.pages.flatMap((p) => p.items) ?? [])
const counts = computed(() => list.data.value?.pages[0]?.counts)

const days = computed(() => {
  const out: {day: string; items: typeof items.value}[] = []
  for (const a of items.value) {
    const day = new Date(a.lastAt).toLocaleDateString(undefined, {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'})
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
const qc = useQueryClient()
const note = ref<Record<string, string>>({})
const mark = useMutation({
  mutationFn: (v: {fingerprint: string; state: 'resolved' | 'muted' | null; note?: string}) => trpc.errors.mark.mutate(v),
  onSuccess: () => {
    void qc.invalidateQueries({queryKey: ['errors.list']})
    void qc.invalidateQueries({queryKey: ['errors.byClient']})
  },
})
/** First seen in the last day, and not already explained by a deploy. */
const brandNew = (a: (typeof items.value)[number]) => !a.newSince && Date.now() - new Date(a.firstSeen).getTime() < 86400_000
const STATUSES = [
  {key: 'open', label: 'Open'},
  {key: 'resolved', label: 'Resolved'},
  {key: 'muted', label: 'Muted'},
] as const

const time = (d: string | Date) => new Date(d).toLocaleTimeString(undefined, {hour: 'numeric', minute: '2-digit'})
const secs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`)
const where = (a: (typeof items.value)[number]) =>
  [a.client, a.source === 'database' ? `${a.clusterName ?? 'cluster'} / ${a.sourceName}` : `${a.serverName ?? 'server'} / ${a.source === 'pm2' ? 'pm2' : 'container'} ${a.sourceName}`]
    .filter(Boolean)
    .join(' · ')
</script>

<template>
  <div>
    <div class="mb-3 flex flex-wrap items-center gap-2">
      <div class="flex rounded-md border border-border p-0.5" role="tablist" aria-label="Status">
        <button
          v-for="t in STATUSES"
          :key="t.key"
          type="button"
          role="tab"
          :aria-selected="status === t.key"
          :class="['rounded px-2 py-0.5 text-xs', status === t.key ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']"
          @click="status = t.key"
        >
          {{ t.label }}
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
          {{ k.label }}<span v-if="counts" class="tabular ml-1 text-fg-muted">{{ counts[k.key] }}</span>
        </button>
      </div>
      <select v-model="range" class="h-8 rounded-md border border-border bg-panel px-2 text-xs" aria-label="Time range">
        <option value="24h">Last 24 hours</option>
        <option value="7d">Last 7 days</option>
        <option value="30d">Last 30 days</option>
      </select>
      <div class="relative ml-auto w-56">
        <Search class="pointer-events-none absolute top-2.5 left-2 size-3.5 text-fg-muted" />
        <Input v-model="typed" placeholder="Message, query, app…" class="h-8 pl-7 text-xs" />
      </div>
      <Button v-if="filtered" size="sm" variant="ghost" @click="reset">Clear filters</Button>
    </div>

    <Card flush :scroll="scroll">
      <p v-if="list.isLoading.value" class="px-4 py-6 text-sm text-fg-muted">Loading…</p>
      <p v-else-if="!items.length" class="px-4 py-6 text-sm text-fg-muted">
        {{ filtered ? 'Nothing matches these filters.' : status === 'open' ? 'Nothing open in the last 7 days.' : status === 'resolved' ? 'Nothing resolved in the last 7 days.' : 'Nothing muted in the last 7 days.' }}
      </p>
      <div v-for="d in days" :key="d.day">
        <p class="sticky top-0 border-b border-border bg-muted/60 px-4 py-1.5 text-xs font-medium text-fg-muted">{{ d.day }}</p>
        <ul class="divide-y divide-border">
          <li v-for="a in d.items" :key="a.id">
            <button type="button" class="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted/50" :aria-expanded="open.has(a.id)" @click="toggle(a.id)">
              <component :is="open.has(a.id) ? ChevronDown : ChevronRight" class="size-3.5 shrink-0 text-fg-muted" />
              <span class="tabular w-16 shrink-0 text-xs text-fg-muted">{{ time(a.lastAt) }}</span>
              <Badge :tone="KIND[a.kind].tone" class="w-28 shrink-0 justify-center">{{ KIND[a.kind].label }}</Badge>
              <span v-if="!fixed" class="w-40 shrink-0 truncate text-xs text-fg-muted" :title="where(a)">{{ a.client ?? a.sourceName }}</span>
              <span class="min-w-0 flex-1 truncate font-mono text-xs">{{ a.title }}</span>
              <Badge v-if="a.newSince" tone="bad" class="shrink-0" :title="`First seen ${dateTime(a.firstSeen)}, after ${a.newSince.component} ${a.newSince.version} was deployed ${dateTime(a.newSince.at)}`">
                new since {{ a.newSince.version }}
              </Badge>
              <Badge v-else-if="a.cameBack" tone="bad" class="shrink-0" :title="`Resolved ${dateTime(a.markedAt)}, then it happened again`">came back</Badge>
              <Badge v-else-if="brandNew(a)" tone="warn" class="shrink-0" :title="`First seen ${dateTime(a.firstSeen)}`">new</Badge>
              <span v-if="a.durationMs" class="tabular shrink-0 text-xs text-fg-muted">{{ secs(a.durationMs) }}</span>
              <span v-if="a.count > 1" class="tabular shrink-0 rounded bg-muted px-1.5 text-xs" :title="`${a.count} times`">×{{ a.count }}</span>
            </button>
            <div v-if="open.has(a.id)" class="space-y-2 border-t border-border bg-muted/30 px-4 py-3 pl-12 text-xs">
              <p class="text-fg-muted">{{ where(a) }}</p>
              <pre v-if="a.detail" class="max-h-96 overflow-auto rounded-md border border-border bg-panel p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">{{ a.detail }}</pre>
              <p class="text-fg-muted">
                <template v-if="a.count > 1">{{ a.count }} times, first {{ dateTime(a.firstAt) }}, last {{ dateTime(a.lastAt) }} ({{ ago(a.lastAt) }})</template>
                <template v-else>{{ dateTime(a.lastAt) }} ({{ ago(a.lastAt) }})</template>
              </p>
              <p v-if="a.mark" class="text-fg-muted">
                {{ a.mark === 'muted' ? 'Muted' : 'Resolved' }} by {{ a.markedBy ?? 'someone' }} {{ ago(a.markedAt) }}<template v-if="a.markNote">: “{{ a.markNote }}”</template>
              </p>
              <p v-if="new Date(a.firstSeen).getTime() < new Date(a.firstAt).getTime()" class="text-fg-muted">First seen {{ dateTime(a.firstSeen) }}.</p>
              <div class="flex flex-wrap items-center gap-2">
                <template v-if="!a.mark || a.cameBack">
                  <Input v-model="note[a.fingerprint]" placeholder="Note (optional): what fixed it, why it's fine" class="h-7 w-72 text-xs" />
                  <Button size="sm" variant="secondary" :loading="mark.isPending.value" @click="mark.mutate({fingerprint: a.fingerprint, state: 'resolved', note: note[a.fingerprint]})">Resolve</Button>
                  <Button size="sm" variant="ghost" :loading="mark.isPending.value" title="Hide it and never alert on it" @click="mark.mutate({fingerprint: a.fingerprint, state: 'muted', note: note[a.fingerprint]})">Mute</Button>
                </template>
                <Button v-else size="sm" variant="secondary" :loading="mark.isPending.value" @click="mark.mutate({fingerprint: a.fingerprint, state: null})">
                  {{ a.mark === 'muted' ? 'Unmute' : 'Reopen' }}
                </Button>
                <span v-if="mark.error.value" class="text-bad">{{ errorMessage(mark.error.value) }}</span>
              </div>
              <p class="flex gap-3">
                <RouterLink v-if="a.client && !client" :to="a.source === 'container' ? `/clients/${a.client}` : `/clients/found/${a.client}`" class="underline">Open the client</RouterLink>
                <RouterLink v-if="a.serverId && !serverId" :to="`/servers/${a.serverId}`" class="underline">Open the server</RouterLink>
              </p>
            </div>
          </li>
        </ul>
      </div>
      <div v-if="list.hasNextPage.value" class="border-t border-border p-3 text-center">
        <Button size="sm" variant="secondary" :loading="list.isFetchingNextPage.value" @click="list.fetchNextPage()">Load older</Button>
      </div>
    </Card>
  </div>
</template>
