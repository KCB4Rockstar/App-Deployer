<script setup lang="ts">
// The dialog that moves a client's database: to another cluster, or between a cluster and the Postgres of the machine
// at its site it runs on. Opened from the client's page and from a cluster's list of databases.
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {Database} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'
import HelperServerPicker from '@/components/HelperServerPicker.vue'

const props = defineProps<{deploymentId: string; codename: string}>()
const open = defineModel<boolean>('open', {required: true})
const emit = defineEmits<{started: [r: {taskId: string}]}>()

const picked = ref('')
const confirm = ref('')
const helperId = ref('')
const q = useQuery({
  queryKey: computed(() => ['deployments.dbMoveTargets', props.deploymentId]),
  queryFn: () => trpc.deployments.dbMoveTargets.query({id: props.deploymentId}),
  enabled: open,
})
const target = computed(() => q.data.value?.targets.find((t) => t.key === picked.value) ?? null)
const current = computed(() => q.data.value?.targets.find((t) => t.current) ?? null)

const move = useMutation({
  mutationFn: () => trpc.deployments.moveDatabase.mutate({id: props.deploymentId, target: target.value!.target, confirm: confirm.value, ...(helperId.value ? {helperId: helperId.value} : {})}),
  onSuccess: (r) => {
    open.value = false
    emit('started', r)
  },
})
watch(
  [open, () => props.deploymentId],
  ([o]) => {
    if (!o) return
    picked.value = ''
    confirm.value = ''
    helperId.value = ''
    move.reset()
    q.refetch()
  },
  {immediate: true},
)
</script>

<template>
  <Modal v-model:open="open" :title="`Move ${codename}'s database`" wide>
    <p v-if="current" class="mb-3 text-sm">Now on <strong>{{ current.name }}</strong>.</p>
    <ol class="mb-4 list-decimal space-y-1 pl-5 text-sm text-fg-muted">
      <li>A new, empty database and login are made where it goes. The deployment keeps running meanwhile.</li>
      <li>The backend is stopped: <strong class="text-fg">the deployment is down from this point</strong>, so nothing is written to the old database any more.</li>
      <li>The database is dumped into the backup bucket (kept there as a backup), then restored into the new one.</li>
      <li>The backend's database settings point at the new one, and it's deployed again at the version it runs.</li>
    </ol>
    <p class="mb-4 text-sm text-fg-muted">
      The old database is never changed or dropped. If anything fails, the backend goes back to the old database and the new one is dropped. How long the
      deployment is down depends on the database's size and, for a machine at a site, its internet: the compressed dump crosses it once.
    </p>
    <p v-if="q.isLoading.value" class="text-sm text-fg-muted">Checking where it can go…</p>
    <p v-else-if="q.error.value" class="mb-4 text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <ul v-else class="mb-4 space-y-1.5">
      <li v-for="t in (q.data.value?.targets ?? []).filter((t) => !t.current)" :key="t.key">
        <label :class="['flex items-start gap-2 rounded-md border p-2 text-sm', t.blocked ? 'border-border opacity-60' : 'cursor-pointer border-border hover:bg-muted', picked === t.key && 'border-fg']">
          <input v-model="picked" type="radio" name="db-move-to" :value="t.key" :disabled="!!t.blocked" class="mt-1" />
          <span>
            <span class="font-medium">{{ t.name }}</span>
            <span v-if="t.target.kind === 'local'" class="ml-1 text-xs text-fg-muted">on the machine the deployment runs on</span>
            <span v-if="t.blocked" class="block text-xs text-warn">{{ t.blocked }}</span>
          </span>
        </label>
      </li>
      <li v-if="q.data.value && !q.data.value.targets.some((t) => !t.current)" class="text-sm text-fg-muted">There's nowhere else to move it: add another cluster first.</li>
    </ul>
    <template v-if="target">
      <HelperServerPicker
        v-if="q.data.value?.helpers"
        v-model="helperId"
        :servers="q.data.value.helpers"
        label="Cloud server that dumps and fills the cluster (so the site's internet only carries the compressed dump)"
      />
      <p class="mb-2 text-sm">Type <span class="font-mono">{{ codename }}</span> to move its database to {{ target.name }}.</p>
      <Input v-model="confirm" mono autocomplete="off" />
    </template>
    <p v-if="move.error.value" class="mt-3 text-sm text-bad">{{ errorMessage(move.error.value) }}</p>
    <div class="mt-4 flex gap-2">
      <Button :disabled="!target || confirm !== codename || (!!q.data.value?.helpers && !helperId)" :loading="move.isPending.value" @click="move.mutate()">
        <Database class="size-4" />Move to {{ target?.name ?? '…' }}
      </Button>
      <Button variant="ghost" @click="open = false">Cancel</Button>
    </div>
  </Modal>
</template>
