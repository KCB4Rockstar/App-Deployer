<script setup lang="ts">
// The commits between the running version and the one picked, shown before deploying it (or, going back, what a
// rollback would undo).
import {computed, ref} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {ChevronDown, ChevronRight, ExternalLink} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'

const props = defineProps<{component: string; from: string; to: string}>()
const open = ref(false)
const q = useQuery({
  queryKey: computed(() => ['deploySettings.changes', props.component, props.from, props.to]),
  queryFn: () => trpc.deploySettings.changes.query({component: props.component, from: props.from, to: props.to}),
  staleTime: 10 * 60_000,
})
const c = computed(() => q.data.value)
</script>

<template>
  <div class="text-xs">
    <p v-if="q.error.value" class="text-bad">{{ errorMessage(q.error.value) }}</p>
    <p v-else-if="c && !c.available" class="text-fg-muted">
      Add a GitHub token in <RouterLink to="/settings/deploy" class="underline">Settings → Deploy</RouterLink> to see what changes between versions.
    </p>
    <p v-else-if="c?.error" class="text-warn">{{ c.error }}</p>
    <template v-else-if="c">
      <button type="button" class="inline-flex items-center gap-1 text-fg-muted hover:text-fg" :aria-expanded="open" @click="open = !open">
        <component :is="open ? ChevronDown : ChevronRight" class="size-3.5" />
        <template v-if="c.back">Going back undoes {{ c.total }} {{ c.total === 1 ? 'commit' : 'commits' }}</template>
        <template v-else>{{ c.total }} {{ c.total === 1 ? 'commit' : 'commits' }} from {{ from }} to {{ to }}</template>
      </button>
      <ul v-if="open" class="mt-1.5 max-h-64 space-y-1 overflow-auto rounded-md border border-border bg-muted/30 p-2">
        <li v-for="x in c.commits" :key="x.sha" class="flex gap-2">
          <a :href="x.url" target="_blank" rel="noopener" class="shrink-0 font-mono text-fg-muted hover:underline">{{ x.sha }}</a>
          <span class="min-w-0 flex-1">{{ x.message }}</span>
          <span class="shrink-0 text-fg-muted">{{ x.author }}<template v-if="x.date"> · {{ ago(x.date) }}</template></span>
        </li>
        <li v-if="c.total > c.commits.length" class="text-fg-muted">and {{ c.total - c.commits.length }} older</li>
        <li v-if="c.compareUrl">
          <a :href="c.compareUrl" target="_blank" rel="noopener" class="inline-flex items-center gap-1 underline">Full comparison on GitHub<ExternalLink class="size-3" /></a>
        </li>
      </ul>
    </template>
  </div>
</template>
