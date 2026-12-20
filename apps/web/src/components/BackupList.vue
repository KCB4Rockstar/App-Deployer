<script setup lang="ts">
// A searchable table of the backups in the bucket (made from database clusters, before they were removed), with
// download and delete. Failed attempts aren't listed; they're in the server's task history.
import {computed, ref} from 'vue'
import {useMutation, useQueryClient} from '@tanstack/vue-query'
import {Download, Search, Trash2} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes, dateTime} from '@/lib/format'
import {backupTrigger} from '@/lib/backups'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'

type Backup = {
  id: string
  codename: string | null
  deploymentId: string | null
  databaseName: string
  reason: string
  description: string | null
  restoreOf: string | null
  objectKey: string
  sizeBytes: number | null
  status: 'running' | 'succeeded' | 'failed'
  requestedBy: string | null
  createdAt: string | Date
}
const props = defineProps<{
  backups: Backup[]
  showClient?: boolean
}>()

const trigger = backupTrigger

/** A pre-restore backup names the backup that was restored, in this browser's time zone like the rest of the table. */
function describe(b: Backup) {
  if (b.reason === 'pre-restore' && b.restoreOf) {
    const of = props.backups.find((x) => x.id === b.restoreOf)
    if (of) return `Automatic, before restoring the backup of ${dateTime(of.createdAt)}`
  }
  return b.description
}

const search = ref('')
const rows = computed(() => {
  const words = search.value.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return props.backups
  return props.backups.filter((b) => {
    const text = [b.codename, trigger(b.reason), describe(b), b.requestedBy, dateTime(b.createdAt), bytes(b.sizeBytes)]
      .join(' ')
      .toLowerCase()
    return words.every((w) => text.includes(w))
  })
})

const download = useMutation({
  mutationFn: (id: string) => trpc.backups.download.mutate({id}),
  onSuccess: (r) => {
    window.location.href = r.url
  },
})

// ---- delete
const qc = useQueryClient()
const selected = ref(new Set<string>())
const selectable = computed(() => rows.value.filter((b) => b.status === 'succeeded'))
const selectedRows = computed(() => props.backups.filter((b) => selected.value.has(b.id)))
const selectedSize = computed(() => selectedRows.value.reduce((n, b) => n + (b.sizeBytes ?? 0), 0))
const allSelected = computed(() => selectable.value.length > 0 && selectable.value.every((b) => selected.value.has(b.id)))
function toggle(id: string) {
  const s = new Set(selected.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  selected.value = s
}
function toggleAll() {
  selected.value = allSelected.value ? new Set() : new Set(selectable.value.map((b) => b.id))
}
const deleteOpen = ref(false)
const removeBackups = useMutation({
  mutationFn: () => trpc.backups.remove.mutate({ids: selectedRows.value.map((b) => b.id)}),
  onSuccess: (r) => {
    selected.value = new Set()
    if (!r.failed.length) deleteOpen.value = false
  },
  onSettled: () => qc.invalidateQueries({queryKey: ['backups.list']}),
})

</script>

<template>
  <div class="flex flex-wrap items-center gap-3 border-b border-border px-4 py-2">
    <label class="relative block w-full max-w-sm">
      <Search class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-fg-muted" />
      <Input v-model="search" placeholder="Search date, trigger, description, who…" class="pl-8" autocomplete="off" />
    </label>
    <template v-if="selectedRows.length">
      <span class="text-sm text-fg-muted">{{ selectedRows.length }} selected · {{ bytes(selectedSize) }}</span>
      <Button size="sm" variant="danger" @click="(deleteOpen = true), removeBackups.reset()"><Trash2 class="size-3.5" />Delete</Button>
      <Button size="sm" variant="ghost" @click="selected = new Set()">Clear</Button>
    </template>
  </div>
  <div class="max-h-[28rem] overflow-auto">
    <table class="w-full text-sm">
      <thead class="sticky top-0 z-10 bg-panel text-left text-xs text-fg-muted shadow-[0_1px_0_var(--color-border)]">
        <tr>
          <th class="w-8 py-2 pl-4">
            <input type="checkbox" :checked="allSelected" :disabled="!selectable.length" title="Select all shown" @change="toggleAll" />
          </th>
          <th class="px-3 py-2 font-medium whitespace-nowrap">Date and time</th>
          <th v-if="showClient" class="px-3 py-2 font-medium">Deployment</th>
          <th class="px-3 py-2 font-medium">Trigger</th>
          <th class="px-3 py-2 font-medium">Description</th>
          <th class="px-3 py-2 font-medium">By</th>
          <th class="px-3 py-2 text-right font-medium">Size</th>
          <th class="px-4 py-2" />
        </tr>
      </thead>
      <tbody>
        <tr v-for="b in rows" :key="b.id" class="border-b border-border align-top last:border-0">
          <td class="py-2 pl-4">
            <input v-if="b.status === 'succeeded'" type="checkbox" :checked="selected.has(b.id)" @change="toggle(b.id)" />
          </td>
          <td class="px-3 py-2 font-mono text-xs whitespace-nowrap" :title="new Date(b.createdAt).toISOString()">{{ dateTime(b.createdAt) }}</td>
          <td v-if="showClient" class="px-3 py-2 whitespace-nowrap">
            <template v-if="b.codename">{{ b.codename }}<span v-if="!b.deploymentId" class="ml-1 text-xs text-fg-muted">(deleted)</span></template>
            <span v-else class="text-fg-muted" :title="`${b.databaseName}, which no deployment uses`">no deployment</span>
          </td>
          <td class="px-3 py-2 whitespace-nowrap">{{ trigger(b.reason) }}</td>
          <td class="min-w-48 px-3 py-2 break-words">{{ describe(b) ?? '—' }}</td>
          <td class="px-3 py-2 text-xs whitespace-nowrap text-fg-muted">{{ b.requestedBy ?? '—' }}</td>
          <td class="px-3 py-2 text-right font-mono text-xs whitespace-nowrap">
            <Badge v-if="b.status === 'running'" tone="warn">in progress</Badge>
            <template v-else>{{ bytes(b.sizeBytes) }}</template>
          </td>
          <td class="px-4 py-1.5 text-right whitespace-nowrap">
            <template v-if="b.status === 'succeeded'">
              <Button
                size="icon"
                variant="ghost"
                title="Download (link valid 15 minutes; recorded in the audit log)"
                :loading="download.isPending.value && download.variables.value === b.id"
                @click="download.mutate(b.id)"
              >
                <Download class="size-3.5" />
              </Button>
              
            </template>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="showClient ? 8 : 7" class="px-4 py-3 text-sm text-fg-muted">{{ backups.length ? 'No backups match.' : 'No backups yet.' }}</td>
        </tr>
      </tbody>
    </table>
  </div>
  <p v-if="download.error.value" class="px-4 py-2 text-sm text-bad">{{ errorMessage(download.error.value) }}</p>

  <Modal v-model:open="deleteOpen" :title="`Delete ${selectedRows.length} backup${selectedRows.length === 1 ? '' : 's'}?`" wide>
    <p class="mb-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm">
      The backup files are deleted from the bucket for good ({{ bytes(selectedSize) }}). They can't be downloaded or restored afterwards.
    </p>
    <ul class="mb-3 max-h-60 space-y-0.5 overflow-y-auto text-sm">
      <li v-for="b in selectedRows" :key="b.id">
        <span class="font-mono text-xs">{{ dateTime(b.createdAt) }}</span>
        <span v-if="showClient" class="ml-2">{{ b.codename }}</span>
        <span class="ml-2 text-fg-muted">{{ trigger(b.reason) }}<template v-if="describe(b)"> · {{ describe(b) }}</template></span>
      </li>
    </ul>
    <div class="flex gap-2">
      <Button variant="danger" :loading="removeBackups.isPending.value" @click="removeBackups.mutate()">Delete for good</Button>
      <Button variant="ghost" @click="deleteOpen = false">Cancel</Button>
    </div>
    <p v-if="removeBackups.error.value" class="mt-2 text-sm text-bad">{{ errorMessage(removeBackups.error.value) }}</p>
    <p v-else-if="removeBackups.data.value?.failed.length" class="mt-2 text-sm text-bad">
      Some couldn't be deleted: {{ removeBackups.data.value.failed.join('; ') }}
    </p>
  </Modal>
</template>
