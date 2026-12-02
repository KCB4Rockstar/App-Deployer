<script setup lang="ts">
import {ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'

const qc = useQueryClient()
const list = useQuery({queryKey: ['components.list'], queryFn: () => trpc.components.list.query()})
const editing = ref<Record<string, {defaultPrefix: string; repo: string}>>({})

const save = useMutation({
  mutationFn: (id: string) => trpc.components.update.mutate({id, ...editing.value[id]!}),
  onSuccess: (_d, id) => {
    delete editing.value[id]
    qc.invalidateQueries({queryKey: ['components.list']})
  },
})
</script>

<template>
  <Card
    title="Components"
    description="The vec-core repos a deployment can include. A new deployment's hostnames are pre-filled as <prefix>.<codename>.varion.one and can be changed per deployment. Changing a prefix here doesn't rename existing hostnames."
    flush
  >
    <table class="w-full text-sm">
      <thead class="border-b border-border text-left text-xs text-fg-muted">
        <tr>
          <th class="px-4 py-2 font-medium">Component</th>
          <th class="px-4 py-2 font-medium">Kind</th>
          <th class="px-4 py-2 font-medium">Repository</th>
          <th class="px-4 py-2 font-medium">Default prefix</th>
          <th class="w-40 px-4 py-2" />
        </tr>
      </thead>
      <tbody>
        <tr v-for="c in list.data.value" :key="c.id" class="border-b border-border last:border-0">
          <td class="px-4 py-2">
            <span class="font-medium">{{ c.name }}</span>
            <Badge v-if="c.required" class="ml-2">required</Badge>
          </td>
          <td class="px-4 py-2 text-fg-muted">{{ c.kind === 'api' ? 'API' : 'Frontend' }}</td>
          <template v-if="editing[c.id]">
            <td class="px-4 py-2"><Input v-model="editing[c.id]!.repo" mono /></td>
            <td class="px-4 py-2"><Input v-model="editing[c.id]!.defaultPrefix" mono /></td>
            <td class="space-x-1 px-4 py-2 text-right">
              <Button size="sm" :loading="save.isPending.value" @click="save.mutate(c.id)">Save</Button>
              <Button size="sm" variant="ghost" @click="delete editing[c.id]">Cancel</Button>
            </td>
          </template>
          <template v-else>
            <td class="px-4 py-2 font-mono text-xs">{{ c.repo }}</td>
            <td class="px-4 py-2 font-mono text-xs">{{ c.defaultPrefix }}<span class="text-fg-muted">.&lt;codename&gt;.varion.one</span></td>
            <td class="px-4 py-2 text-right">
              <Button size="sm" variant="secondary" @click="editing[c.id] = {defaultPrefix: c.defaultPrefix, repo: c.repo}">Edit</Button>
            </td>
          </template>
        </tr>
      </tbody>
    </table>
    <p v-if="save.error.value" class="px-4 pb-3 text-sm text-bad">{{ errorMessage(save.error.value) }}</p>
  </Card>
</template>
