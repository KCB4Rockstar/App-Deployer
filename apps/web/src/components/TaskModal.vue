<script setup lang="ts">
// Live output of one server task (setup, deploy, ...). Polls every second while it runs.
import {computed, nextTick, ref, watch} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import {ago} from '@/lib/format'
import {taskLabel, taskTone} from '@/lib/tasks'
import Badge from '@/components/ui/Badge.vue'
import Modal from '@/components/ui/Modal.vue'

const taskId = defineModel<string | null>('taskId', {required: true})
const emit = defineEmits<{finished: []}>()

const task = useQuery({
  queryKey: computed(() => ['servers.task', taskId.value]),
  queryFn: () => trpc.servers.task.query({taskId: taskId.value!}),
  enabled: computed(() => !!taskId.value),
  refetchInterval: (q) => (q.state.data?.status === 'running' ? 1000 : false),
})
const open = computed({get: () => !!taskId.value, set: (v) => !v && (taskId.value = null)})

watch(
  () => task.data.value?.status,
  (now, before) => {
    if (before === 'running' && now !== 'running') emit('finished')
  },
)

const outputEl = ref<HTMLElement | null>(null)
watch(
  () => task.data.value?.output,
  async () => {
    const el = outputEl.value
    const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 40
    await nextTick()
    if (atBottom && outputEl.value) outputEl.value.scrollTop = outputEl.value.scrollHeight
  },
)
</script>

<template>
  <Modal v-model:open="open" :title="task.data.value ? taskLabel(task.data.value) : 'Task'" wide>
    <template v-if="task.data.value">
      <div class="mb-3 flex items-center gap-2 text-sm">
        <Badge :tone="taskTone(task.data.value.status)">{{ task.data.value.status }}</Badge>
        <span class="text-xs text-fg-muted">started {{ ago(task.data.value.createdAt) }} by {{ task.data.value.requestedBy }}</span>
      </div>
      <pre
        ref="outputEl"
        class="max-h-[55vh] overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap"
      >{{ task.data.value.output || (task.data.value.status === 'running' ? 'Waiting for output…' : 'No output.') }}</pre>
      <p v-if="task.data.value.error" class="mt-3 text-sm text-bad">{{ task.data.value.error }}</p>
    </template>
  </Modal>
</template>
