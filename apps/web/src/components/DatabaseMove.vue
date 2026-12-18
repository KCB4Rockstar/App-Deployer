<script setup lang="ts">
// Moving a client's database: to another cluster, or between a cluster and the Postgres of the machine at its site it
// runs on. The apps stay where they are. The backend is stopped while the data is copied, and the old database is kept
// as it was.
import {computed, ref, watch} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {ArrowLeftRight, Database} from 'lucide-vue-next'
import {trpc} from '@/lib/trpc'
import {ago} from '@/lib/format'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import DatabaseMoveDialog from '@/components/DatabaseMoveDialog.vue'
import DatabaseSwitchDialog from '@/components/DatabaseSwitchDialog.vue'

const props = defineProps<{deploymentId: string; codename: string; busy: boolean}>()
const emit = defineEmits<{started: [r: {taskId: string}]; openTask: [taskId: string]}>()

const open = ref(false)
const switchOpen = ref(false)
const q = useQuery({
  queryKey: computed(() => ['deployments.dbMoveTargets', props.deploymentId]),
  queryFn: () => trpc.deployments.dbMoveTargets.query({id: props.deploymentId}),
})
// A move (or any task) that finishes can change where the database is and what's listed.
watch(
  () => props.busy,
  (b) => !b && q.refetch(),
)
const moves = computed(() => q.data.value?.moves ?? [])

function openMove() {
  open.value = true
}
</script>

<template>
  <Card title="Move the database">
    <p class="mb-3 text-sm text-fg-muted">
      Moves the deployment's data to another cluster{{ q.data.value?.targets.some((t) => t.key === 'local') ? ", or between a cluster and this machine's own Postgres" : '' }}. The apps
      stay where they are. The deployment is down while the data is copied; the old database is kept as it was.
    </p>
    <div class="flex flex-wrap gap-2">
      <Button variant="secondary" :disabled="busy" @click="openMove"><Database class="size-4" />Move the database</Button>
      <Button variant="ghost" :disabled="busy" title="Point the backend at a database already on a cluster, such as one restored from a backup" @click="switchOpen = true">
        <ArrowLeftRight class="size-4" />Switch the database
      </Button>
    </div>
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

  <DatabaseSwitchDialog v-model:open="switchOpen" :deployment-id="deploymentId" :codename="codename" @started="(r) => emit('started', r)" />
  <DatabaseMoveDialog v-model:open="open" :deployment-id="deploymentId" :codename="codename" @started="(r) => emit('started', r)" />
</template>
