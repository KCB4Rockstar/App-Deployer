<script setup lang="ts">
// The report builder's seeded reports in this client's database against the ones its backend version ships, and a
// button that runs the backend's sync (node server/rb/seeds/sync.js). The check only reads, in the backend container.
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {ChevronRight, RefreshCw, RotateCw} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import SeedDiff from '@/components/SeedDiff.vue'

const props = defineProps<{deploymentId: string; busy: boolean}>()
const emit = defineEmits<{started: [r: {taskId: string}]}>()

const check = useQuery({
  queryKey: computed(() => ['deployments.reportSeeds', props.deploymentId]),
  queryFn: () => trpc.deployments.reportSeeds.query({id: props.deploymentId}),
  // Each check starts node in the backend container, so only on opening the page, after a task, or by hand.
  staleTime: 5 * 60_000,
  refetchOnWindowFocus: false,
  retry: false,
})
const sync = useMutation({
  mutationFn: (force?: string[]) => trpc.deployments.syncReports.mutate({id: props.deploymentId, ...(force?.length ? {force} : {})}),
  onSuccess: (r, force) => {
    if (force?.length) picked.value = []
    emit('started', r)
  },
})

const r = computed(() => check.data.value)
const checked = computed(() => (r.value?.state === 'checked' ? r.value : null))
// What a sync changes, and what it leaves as it is (edited or taken over in the builder).
const needing = computed(() => checked.value?.reports.filter((x) => x.status === 'missing' || x.status === 'outdated' || x.status === 'error') ?? [])
const left = computed(() => checked.value?.reports.filter((x) => x.status === 'edited' || x.status === 'user-owned') ?? [])
const editedKeys = computed(() => left.value.filter((x) => x.status === 'edited').map((x) => x.key))

const open = ref<string[]>([])
const toggle = (key: string) => (open.value = open.value.includes(key) ? open.value.filter((k) => k !== key) : [...open.value, key])
const picked = ref<string[]>([])
// Keep only picks that are still edited after a re-check.
watch(editedKeys, (keys) => (picked.value = picked.value.filter((k) => keys.includes(k))))
const allPicked = computed({
  get: () => editedKeys.value.length > 0 && picked.value.length === editedKeys.value.length,
  set: (v: boolean) => (picked.value = v ? [...editedKeys.value] : []),
})
function overwrite() {
  const names = left.value.filter((x) => picked.value.includes(x.key)).map((x) => x.name ?? x.key)
  const ok = confirm(
    `Overwrite ${names.length === 1 ? names[0] : `these ${names.length} reports`} with this backend's seed?\n\n` +
      (names.length > 1 ? names.map((n) => `• ${n}`).join('\n') + '\n\n' : '') +
      "The changes made in the builder are replaced (their category, order, visibility and permissions are kept). The edited version stays in each report's history in the builder, so it can be restored there. The sync then runs as usual.",
  )
  if (ok) sync.mutate([...picked.value])
}

const STATUS: Record<string, {label: string; tone: 'ok' | 'warn' | 'bad' | 'neutral'; title: string}> = {
  missing: {label: 'missing', tone: 'warn', title: 'Not in the database yet; syncing adds it'},
  outdated: {label: 'out of date', tone: 'warn', title: 'This backend has a newer definition; syncing updates it (keeping its category, order, visibility and permissions)'},
  edited: {label: 'edited', tone: 'warn', title: "Its content was changed in the builder, so syncing leaves it as it is"},
  'user-owned': {label: 'taken over', tone: 'neutral', title: "Someone took it over in the builder, so it's theirs and syncing leaves it"},
  error: {label: 'error', tone: 'bad', title: "Couldn't be compared"},
  current: {label: 'current', tone: 'ok', title: 'Matches this backend version'},
}
const summary = computed(() => {
  const c = checked.value?.counts
  if (!c) return ''
  const parts = [
    c.missing && `${c.missing} missing`,
    c.outdated && `${c.outdated} out of date`,
    c.error && `${c.error} couldn't be checked`,
    `${c.current} current`,
    c.edited && `${c.edited} edited in the builder`,
    c['user-owned'] && `${c['user-owned']} taken over`,
  ]
  return parts.filter(Boolean).join(' · ')
})
</script>

<template>
  <Card title="Reports" description="The report builder's seeded reports in this client's database, against the ones its backend version ships.">
    <template #actions>
      <Button size="sm" variant="ghost" title="Check again" :loading="check.isFetching.value" @click="check.refetch()"><RefreshCw class="size-3.5" />Check</Button>
      <Button
        v-if="r?.state === 'checked' || r?.state === 'failed'"
        size="sm"
        :variant="checked?.synced ? 'secondary' : 'primary'"
        :disabled="busy"
        :loading="sync.isPending.value && !sync.variables.value?.length"
        title="Runs node server/rb/seeds/sync.js in the backend: adds missing reports and updates out-of-date ones. Reports edited or taken over in the builder are left alone."
        @click="sync.mutate(undefined)"
      >
        <RotateCw class="size-3.5" />Sync reports
      </Button>
    </template>

    <p v-if="check.isPending.value" class="text-sm text-fg-muted">Checking in the backend container…</p>
    <p v-else-if="check.error.value" class="text-sm text-bad">{{ errorMessage(check.error.value) }}</p>
    <template v-else-if="r">
      <p v-if="r.state === 'unavailable'" class="text-sm text-fg-muted">{{ r.reason }}</p>
      <p v-else-if="r.state === 'unsupported'" class="text-sm text-fg-muted">This backend version has no seeded reports.</p>
      <p v-else-if="r.state === 'failed'" class="text-sm text-bad">Couldn't check: {{ r.error }}</p>
      <template v-else>
        <div class="flex flex-wrap items-center gap-2">
          <Badge :tone="r.synced ? 'ok' : 'warn'">{{ r.synced ? 'synced' : 'needs a sync' }}</Badge>
          <span class="text-sm">{{ summary }}</span>
          <span class="ml-auto text-xs text-fg-muted">checked {{ ago(r.checkedAt) }}</span>
        </div>
        <details v-if="needing.length" class="mt-3" :open="needing.length <= 12">
          <summary class="cursor-pointer text-xs text-fg-muted hover:text-fg">{{ needing.length }} for the sync to add or update</summary>
          <ul class="mt-2 max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border">
            <li v-for="x in needing" :key="x.key" class="flex items-center gap-2 px-3 py-1.5 text-sm">
              <span class="min-w-0 truncate">{{ x.name ?? x.key }}</span>
              <span class="hidden min-w-0 truncate font-mono text-xs text-fg-muted sm:inline">{{ x.key }}</span>
              <Badge class="ml-auto" :tone="STATUS[x.status]?.tone" :title="x.error ?? STATUS[x.status]?.title">{{ STATUS[x.status]?.label ?? x.status }}</Badge>
            </li>
          </ul>
        </details>

        <div v-if="left.length" class="mt-4">
          <div class="flex flex-wrap items-center gap-2">
            <h4 class="text-sm font-medium">Left as they are by the sync ({{ left.length }})</h4>
            <span class="text-xs text-fg-muted">Changed in the builder, so syncing doesn't overwrite them. Open one to see how it differs from this backend's seed.</span>
          </div>
          <p v-if="r.overrideBlocked" class="mt-1 text-xs text-fg-muted">{{ r.overrideBlocked }}</p>
          <ul class="mt-2 divide-y divide-border rounded-md border border-border">
            <li v-if="!r.overrideBlocked && editedKeys.length > 1" class="flex items-center gap-2 bg-muted/30 px-3 py-1.5 text-xs text-fg-muted">
              <input v-model="allPicked" type="checkbox" class="size-3.5" title="Pick every edited report" />
              <span>All edited reports</span>
            </li>
            <li v-for="x in left" :key="x.key" class="text-sm">
              <div class="flex items-center gap-2 px-3 py-1.5">
                <input
                  v-if="!r.overrideBlocked"
                  v-model="picked"
                  type="checkbox"
                  class="size-3.5"
                  :value="x.key"
                  :disabled="x.status !== 'edited'"
                  :title="x.status === 'edited' ? 'Pick to overwrite with the seed' : 'Taken over in the builder, so it is theirs and is not overwritten'"
                />
                <button type="button" class="flex min-w-0 items-center gap-1.5 text-left hover:text-fg" :disabled="!x.changes" @click="toggle(x.key)">
                  <ChevronRight v-if="x.changes" :class="['size-3.5 shrink-0 text-fg-muted transition-transform', open.includes(x.key) && 'rotate-90']" />
                  <span class="min-w-0 truncate">{{ x.name ?? x.key }}</span>
                </button>
                <span class="hidden min-w-0 truncate font-mono text-xs text-fg-muted sm:inline">{{ x.key }}</span>
                <span class="ml-auto shrink-0 text-xs text-fg-muted">
                  <template v-if="x.changes">{{ x.changes.length }} difference{{ x.changes.length === 1 ? '' : 's' }}</template>
                  <template v-if="x.editedAt"> · saved {{ ago(x.editedAt) }}<template v-if="x.editedBy"> by {{ x.editedBy }}</template></template>
                </span>
                <Badge :tone="STATUS[x.status]?.tone" :title="STATUS[x.status]?.title">{{ STATUS[x.status]?.label ?? x.status }}</Badge>
              </div>
              <div v-if="open.includes(x.key) && x.changes" class="border-t border-border bg-muted/20 px-3 py-2">
                <p class="mb-2 text-xs text-fg-muted">
                  <span class="font-mono text-bad">-</span> this backend's seed &nbsp; <span class="font-mono text-ok">+</span> the report as it is now (v{{ x.version }}). Category, order,
                  visibility, permissions and tags aren't compared: they're the builder's.
                  <template v-if="x.seedChanged"><br />The seed has also changed since this report was last seeded, so some differences come from the new seed rather than from edits.</template>
                </p>
                <p v-if="!x.changes.length" class="text-xs text-fg-muted">No differences left in its content.</p>
                <SeedDiff v-else :changes="x.changes" />
              </div>
              <p v-if="x.diffError" class="border-t border-border px-3 py-1.5 text-xs text-bad">Couldn't compare it: {{ x.diffError }}</p>
            </li>
          </ul>
          <div v-if="!r.overrideBlocked && editedKeys.length" class="mt-2 flex items-center gap-2">
            <Button size="sm" variant="secondary" :disabled="!picked.length || busy" :loading="sync.isPending.value && !!sync.variables.value?.length" @click="overwrite">
              Overwrite {{ picked.length || '' }} with the seed
            </Button>
            <span class="text-xs text-fg-muted">Replaces the builder's changes with the seed, then syncs. The edited versions stay in each report's history.</span>
          </div>
        </div>
      </template>
    </template>
    <p v-if="sync.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(sync.error.value) }}</p>
  </Card>
</template>
