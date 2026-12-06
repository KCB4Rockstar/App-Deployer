<script setup lang="ts">
// Points a client's backend at a database already on a cluster (one restored from a backup, say): pick the cluster,
// then the database. Nothing is copied. A database another client uses, or that anything is connected to, can't be
// picked; neither can one owned by the cluster's admin login.
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {ArrowLeftRight} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {bytes} from '@/lib/format'
import Button from '@/components/ui/Button.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'

const props = defineProps<{deploymentId: string; codename: string}>()
const open = defineModel<boolean>('open', {required: true})
const emit = defineEmits<{started: [r: {taskId: string}]}>()

const clusterId = ref('')
const picked = ref('')
const confirm = ref('')
const clusters = useQuery({queryKey: ['clusters.list'], queryFn: () => trpc.clusters.list.query(), enabled: open})
const q = useQuery({
  queryKey: computed(() => ['deployments.dbSwitchOptions', props.deploymentId, clusterId.value]),
  queryFn: () => trpc.deployments.dbSwitchOptions.query({id: props.deploymentId, clusterId: clusterId.value}),
  enabled: computed(() => open.value && !!clusterId.value),
  retry: false,
})
const target = computed(() => q.data.value?.databases.find((d) => d.name === picked.value && !d.blocked) ?? null)
const clusterName = computed(() => clusters.data.value?.find((c) => c.id === clusterId.value)?.name ?? '')

const switchDb = useMutation({
  mutationFn: () => trpc.deployments.switchDatabase.mutate({id: props.deploymentId, clusterId: clusterId.value, database: picked.value, confirm: confirm.value}),
  onSuccess: (r) => {
    open.value = false
    emit('started', r)
  },
})
watch(clusterId, () => {
  picked.value = ''
  confirm.value = ''
})
watch(
  [open, () => props.deploymentId],
  ([o]) => {
    if (!o) return
    clusterId.value = ''
    picked.value = ''
    confirm.value = ''
    switchDb.reset()
  },
  {immediate: true},
)
</script>

<template>
  <Modal v-model:open="open" :title="`Switch ${codename} to another database`" wide>
    <p class="mb-3 text-sm text-fg-muted">
      The backend is pointed at a database that's already on a cluster, such as one restored from a backup, and deployed again at the version it runs. Nothing is copied:
      it starts using what's in that database. The database it uses now is left as it was. If the deploy fails, it goes back to the old one.
    </p>
    <Field label="Cluster" class="mb-3">
      <select v-model="clusterId" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm">
        <option value="" disabled>Pick a cluster</option>
        <option v-for="c in clusters.data.value ?? []" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
    </Field>
    <template v-if="clusterId">
      <p v-if="q.isLoading.value" class="text-sm text-fg-muted">Reading {{ clusterName }}'s databases…</p>
      <p v-else-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
      <template v-else-if="q.data.value">
        <p v-if="q.data.value.blocked" class="mb-3 rounded-md border border-warn/40 bg-warn/8 p-2 text-sm text-warn">{{ q.data.value.blocked }}</p>
        <p v-if="q.data.value.error" class="mb-3 text-sm text-bad">{{ q.data.value.error }}</p>
        <p class="mb-1.5 text-xs font-medium text-fg-muted">Database</p>
        <ul class="mb-3 max-h-72 space-y-1.5 overflow-y-auto">
          <li v-for="d in q.data.value.databases" :key="d.name">
            <label
              :class="['flex items-start gap-2 rounded-md border p-2 text-sm', d.blocked ? 'border-border opacity-60' : 'cursor-pointer border-border hover:bg-muted', picked === d.name && 'border-fg']"
            >
              <input v-model="picked" type="radio" name="db-switch-to" :value="d.name" :disabled="!!d.blocked" class="mt-1" />
              <span class="min-w-0 flex-1">
                <span class="font-mono text-xs font-medium">{{ d.name }}</span>
                <span class="ml-2 text-xs text-fg-muted">{{ d.owner }} · {{ bytes(d.sizeBytes) }}</span>
                <span v-if="d.blocked" class="block text-xs text-warn">{{ d.blocked }}</span>
                <span v-else-if="picked === d.name && d.note" class="block text-xs text-fg-muted">{{ d.note }}</span>
              </span>
            </label>
          </li>
          <li v-if="!q.data.value.databases.length && !q.data.value.error" class="text-sm text-fg-muted">There are no databases on {{ clusterName }}.</li>
        </ul>
      </template>
    </template>
    <template v-if="target && !q.data.value?.blocked">
      <p class="mb-2 text-sm">Type <span class="font-mono">{{ codename }}</span> to switch its backend to {{ target.name }} on {{ clusterName }}.</p>
      <Input v-model="confirm" mono autocomplete="off" />
    </template>
    <p v-if="switchDb.error.value" class="mt-3 text-sm text-bad">{{ errorMessage(switchDb.error.value) }}</p>
    <div class="mt-4 flex gap-2">
      <Button :disabled="!target || !!q.data.value?.blocked || confirm !== codename" :loading="switchDb.isPending.value" @click="switchDb.mutate()">
        <ArrowLeftRight class="size-4" />Switch to {{ target?.name ?? '…' }}
      </Button>
      <Button variant="ghost" @click="open = false">Cancel</Button>
    </div>
  </Modal>
</template>
