<script setup lang="ts">
// One run of a repo's image workflow (GitHub Actions): where it is, how it ended, and a link to it on GitHub.
import {computed} from 'vue'
import {CircleCheck, CircleX, CircleSlash, Clock, ExternalLink, LoaderCircle, Tag, GitBranch} from 'lucide-vue-next'
import {ago} from '@/lib/format'

type Build = {
  ref: string
  publishes: boolean
  sha: string
  title: string
  status: 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'skipped'
  startedAt: string | null
  updatedAt: string
  url: string
  step: {name: string; done: number; total: number} | null
  failedStep: string | null
}
const p = defineProps<{build: Build}>()

const LOOK: Record<Build['status'], {label: string; class: string}> = {
  queued: {label: 'Waiting', class: 'text-fg-muted'},
  running: {label: 'Building', class: 'text-accent'},
  passed: {label: 'Passed', class: 'text-ok'},
  failed: {label: 'Failed', class: 'text-bad'},
  cancelled: {label: 'Cancelled', class: 'text-fg-muted'},
  skipped: {label: 'Skipped', class: 'text-fg-muted'},
}
const look = computed(() => {
  const l = LOOK[p.build.status]
  // A tag that passed was published; a branch that passed was only checked.
  return p.build.status === 'passed' ? {...l, label: p.build.publishes ? 'Published' : 'Checks passed'} : l
})

/** "4m 12s": how long it took, or has taken so far. */
const took = computed(() => {
  if (!p.build.startedAt) return null
  const end = p.build.status === 'running' || p.build.status === 'queued' ? Date.now() : new Date(p.build.updatedAt).getTime()
  const s = Math.max(0, Math.round((end - new Date(p.build.startedAt).getTime()) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
})
</script>

<template>
  <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 text-sm">
    <span :class="['inline-flex w-32 shrink-0 items-center gap-1.5 text-xs font-medium', look.class]">
      <LoaderCircle v-if="build.status === 'running'" class="size-4 animate-spin" />
      <Clock v-else-if="build.status === 'queued'" class="size-4" />
      <CircleCheck v-else-if="build.status === 'passed'" class="size-4" />
      <CircleX v-else-if="build.status === 'failed'" class="size-4" />
      <CircleSlash v-else class="size-4" />
      {{ look.label }}
    </span>
    <span class="inline-flex shrink-0 items-center gap-1 font-mono text-xs" :title="build.publishes ? 'A release tag: publishes the image if it passes' : 'A branch: checked, nothing published'">
      <Tag v-if="build.publishes" class="size-3" /><GitBranch v-else class="size-3 text-fg-muted" />{{ build.ref }}
    </span>
    <span class="min-w-0 flex-1 truncate text-fg-muted" :title="build.title">{{ build.title }}</span>
    <span class="shrink-0 text-xs text-fg-muted">
      <template v-if="build.status === 'running' && build.step">{{ build.step.name }} · step {{ build.step.done + 1 }} of {{ build.step.total }} · </template>
      <template v-if="build.status === 'failed' && build.failedStep"><span class="text-bad">at “{{ build.failedStep }}”</span> · </template>
      <template v-if="took">{{ took }} · </template>{{ ago(build.updatedAt) }}
    </span>
    <a :href="build.url" target="_blank" rel="noopener" class="inline-flex shrink-0 items-center gap-1 text-xs underline">Details<ExternalLink class="size-3" /></a>
  </div>
</template>
