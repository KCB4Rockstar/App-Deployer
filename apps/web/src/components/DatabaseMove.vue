<script setup lang="ts">
// Moving a client's database: to another cluster, or between a cluster and the Postgres of the machine at its site it
// runs on. The apps stay where they are. The backend is stopped while the data is copied, and the old database is kept
// as it was.
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {Database} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'

const props = defineProps<{deploymentId: string; codename: string; busy: boolean}>()
const emit = defineEmits<{started: [r: {taskId: string}]; openTask: [taskId: string]}>()

const open = ref(false)
const picked = ref('')
const confirm = ref('')
const q = useQuery({
  queryKey: computed(() => ['deployments.dbMoveTargets', props.deploymentId]),
  queryFn: () => trpc.deployments.dbMoveTargets.query({id: props.deploymentId}),
})
// A move (or any task) that finishes can change where the database is and what's listed.
watch(
  () => props.busy,
  (b) => !b && q.refetch(),
)
const target = computed(() => q.data.value?.targets.find((t) => t.key === picked.value) ?? null)
const current = computed(() => q.data.value?.targets.find((t) => t.current) ?? null)
const moves = computed(() => q.data.value?.moves ?? [])

const move = useMutation({
  mutationFn: () => trpc.deployments.moveDatabase.mutate({id: props.deploymentId, target: target.value!.target, confirm: confirm.value}),
  onSuccess: (r) => {
    open.value = false
    emit('started', r)
  },
})
function openMove() {
  open.value = true
  picked.value = ''
  confirm.value = ''
  move.reset()
  q.refetch()
}
</script>

<template>
  <Card title="Move the database">
    <p class="mb-3 text-sm text-fg-muted">
      Moves the client's data to another cluster{{ q.data.value?.targets.some((t) => t.key === 'local') ? ", or between a cluster and this machine's own Postgres" : '' }}. The apps
      stay where they are. The client is down while the data is copied; the old database is kept as it was.
    </p>
    <Button variant="secondary" :disabled="busy" @click="openMove"><Database class="size-4" />Move the database</Button>
    <ul v-if="moves.length" class="mt-3 space-y-1.5 text-xs">
      <li v-for="m in moves.slice(0, 3)" :key="m.id" class="cursor-pointer rounded-md border border-border p-2 hover:bg-muted/60" @click="m.taskId && emit('openTask', m.taskId)">
        <div class="flex items-center gap-2">
          <Badge :tone="m.status === 'succeeded' ? 'ok' : m.status === 'failed' ? 'bad' : 'neutral'">{{ m.status }}</Badge>
          <span class="text-fg-muted">{{ ago(m.createdAt) }} · {{ m.requestedBy }}</span>
        </div>
        <p class="mt-1">{{ m.fromName }} → {{ m.toName }}</p>
        <p v-if="m.status === 'succeeded'" class="text-fg-muted">The old database ({{ m.fromName }}) is kept as it was at the move; remove it by hand once you're sure.</p>
        <p v-else-if="m.error" class="truncate text-bad" :title="m.error">{{ m.error }}</p>
      </li>
    </ul>
  </Card>

  <Modal v-model:open="open" :title="`Move ${codename}'s database`" wide>
    <p v-if="current" class="mb-3 text-sm">Now on <strong>{{ current.name }}</strong>.</p>
    <ol class="mb-4 list-decimal space-y-1 pl-5 text-sm text-fg-muted">
      <li>A new, empty database and login are made where it goes. The client keeps running meanwhile.</li>
      <li>The backend is stopped: <strong class="text-fg">the client is down from this point</strong>, so nothing is written to the old database any more.</li>
      <li>The database is dumped into the backup bucket (kept there as a backup), then restored into the new one.</li>
      <li>The backend's database settings point at the new one, and it's deployed again at the version it runs.</li>
    </ol>
    <p class="mb-4 text-sm text-fg-muted">
      The old database is never changed or dropped. If anything fails, the backend goes back to the old database and the new one is dropped. How long the
      client is down depends on the database's size and, for a machine at a site, its internet: the compressed dump crosses it once.
    </p>
    <p v-if="q.isLoading.value" class="text-sm text-fg-muted">Checking where it can go…</p>
    <ul v-else class="mb-4 space-y-1.5">
      <li v-for="t in (q.data.value?.targets ?? []).filter((t) => !t.current)" :key="t.key">
        <label :class="['flex items-start gap-2 rounded-md border p-2 text-sm', t.blocked ? 'border-border opacity-60' : 'cursor-pointer border-border hover:bg-muted', picked === t.key && 'border-fg']">
          <input v-model="picked" type="radio" name="db-move-to" :value="t.key" :disabled="!!t.blocked" class="mt-1" />
          <span>
            <span class="font-medium">{{ t.name }}</span>
            <span v-if="t.target.kind === 'local'" class="ml-1 text-xs text-fg-muted">on the machine the client runs on</span>
            <span v-if="t.blocked" class="block text-xs text-warn">{{ t.blocked }}</span>
          </span>
        </label>
      </li>
      <li v-if="q.data.value && !q.data.value.targets.some((t) => !t.current)" class="text-sm text-fg-muted">There's nowhere else to move it: add another cluster first.</li>
    </ul>
    <template v-if="target">
      <p class="mb-2 text-sm">Type <span class="font-mono">{{ codename }}</span> to move its database to {{ target.name }}.</p>
      <Input v-model="confirm" mono autocomplete="off" />
    </template>
    <p v-if="move.error.value" class="mt-3 text-sm text-bad">{{ errorMessage(move.error.value) }}</p>
    <div class="mt-4 flex gap-2">
      <Button :disabled="!target || confirm !== codename" :loading="move.isPending.value" @click="move.mutate()">
        <Database class="size-4" />Move to {{ target?.name ?? '…' }}
      </Button>
      <Button variant="ghost" @click="open = false">Cancel</Button>
    </div>
  </Modal>
</template>
