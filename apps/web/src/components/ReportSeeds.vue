<script setup lang="ts">
// The report builder's seeded reports in this client's database against the ones its backend version ships, and a
// button that runs the backend's sync (node server/rb/seeds/sync.js). The check only reads, in the backend container.
import {computed} from 'vue'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {RefreshCw, RotateCw} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'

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
  mutationFn: () => trpc.deployments.syncReports.mutate({id: props.deploymentId}),
  onSuccess: (r) => emit('started', r),
})

const r = computed(() => check.data.value)
const checked = computed(() => (r.value?.state === 'checked' ? r.value : null))
const needing = computed(() => checked.value?.reports.filter((x) => x.status !== 'current') ?? [])

const STATUS: Record<string, {label: string; tone: 'ok' | 'warn' | 'bad' | 'neutral'; title: string}> = {
  missing: {label: 'missing', tone: 'warn', title: 'Not in the database yet; syncing adds it'},
  outdated: {label: 'out of date', tone: 'warn', title: 'This backend has a newer definition; syncing updates it (keeping its category, order, visibility and permissions)'},
  edited: {label: 'edited', tone: 'neutral', title: "Its content was changed in the builder, so syncing leaves it as it is"},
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
        :loading="sync.isPending.value"
        title="Runs node server/rb/seeds/sync.js in the backend: adds missing reports and updates out-of-date ones. Reports edited or taken over in the builder are left alone."
        @click="sync.mutate()"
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
        <details v-if="needing.length" class="mt-3" :open="!r.synced && needing.length <= 12">
          <summary class="cursor-pointer text-xs text-fg-muted hover:text-fg">{{ needing.length }} not current</summary>
          <ul class="mt-2 max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border">
            <li v-for="x in needing" :key="x.key" class="flex items-center gap-2 px-3 py-1.5 text-sm">
              <span class="min-w-0 truncate">{{ x.name ?? x.key }}</span>
              <span class="hidden min-w-0 truncate font-mono text-xs text-fg-muted sm:inline">{{ x.key }}</span>
              <Badge class="ml-auto" :tone="STATUS[x.status]?.tone" :title="x.error ?? STATUS[x.status]?.title">{{ STATUS[x.status]?.label ?? x.status }}</Badge>
            </li>
          </ul>
        </details>
      </template>
    </template>
    <p v-if="sync.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(sync.error.value) }}</p>
  </Card>
</template>
