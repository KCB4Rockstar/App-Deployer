<script setup lang="ts">
// A server's disks, read live through its agent: how full each filesystem is, what Docker takes, and a scan of one
// filesystem to find its biggest folders (browsable, folder by folder) and its biggest files. Only reads.
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {RefreshCw, Search, ChevronRight, Folder, Trash2} from 'lucide-vue-next'
import type {DiskNode} from '@deployer/shared'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes, dateTime} from '@/lib/format'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Donut from '@/components/ui/Donut.vue'

const props = defineProps<{serverId: string}>()
const q = useQuery({
  queryKey: computed(() => ['servers.disk', props.serverId]),
  queryFn: () => trpc.servers.disk.query({id: props.serverId}),
  // While a scan or an image removal runs, look for its answer every few seconds.
  refetchInterval: (query) => {
    const d = query.state.data?.disk
    return d?.scan?.running || d?.prune?.status === 'running' ? 4_000 : 120_000
  },
})
const disk = computed(() => q.data.value?.disk ?? null)
const scanState = computed(() => disk.value?.scan ?? null)
const scan = computed(() => scanState.value?.scan ?? null)

const start = useMutation({
  mutationFn: (path: string) => trpc.servers.scanDisk.mutate({id: props.serverId, path}),
  onSuccess: () => q.refetch(),
})

// Images no container uses, and removing them (a task on the server).
const showImages = ref(false)
const unused = computed(() => disk.value?.unused.images ?? [])
const imagesRow = computed(() => disk.value?.docker?.find((d) => d.Type === 'Images') ?? null)
const pruning = computed(() => disk.value?.prune?.status === 'running')
const prune = useMutation({
  mutationFn: () => trpc.servers.pruneImages.mutate({id: props.serverId}),
  onSuccess: () => q.refetch(),
})
function askPrune() {
  const n = unused.value.length
  if (
    confirm(
      `Remove ${n} image${n === 1 ? '' : 's'} that no container uses? Each deployment's current image and the one it can go back to stay. A removed image is downloaded again if it's ever deployed.`,
    )
  )
    prune.mutate()
}
const imageName = (i: {id: string; tags: string[]}) => i.tags[0] ?? `untagged ${i.id.replace(/^sha256:/, '').slice(0, 12)}`

// The folder being looked at: names from the scan's root down.
const trail = ref<string[]>([])
watch(() => scan.value?.scannedAt, () => (trail.value = []))
const nodes = computed(() => {
  const out: DiskNode[] = []
  let n: DiskNode | undefined = scan.value?.tree
  if (!n) return out
  out.push(n)
  for (const name of trail.value) {
    n = n.k?.find((k) => k.n === name)
    if (!n) break
    out.push(n)
  }
  return out
})
const current = computed(() => nodes.value[nodes.value.length - 1] ?? null)
function join(base: string, name: string) {
  return base.endsWith('/') ? base + name : `${base}/${name}`
}
const currentPath = computed(() => trail.value.reduce((p, n) => join(p, n), scan.value?.path ?? '/'))
function crumbPath(i: number) {
  return trail.value.slice(0, i).reduce((p, n) => join(p, n), scan.value?.path ?? '/')
}

/** What the usual big folders are, so the list says what can be done about them. */
const HINTS: Record<string, string> = {
  '/var/lib/docker': 'Docker: images, containers, volumes and build cache',
  '/var/lib/docker/overlay2': "image layers and containers' own files",
  '/var/lib/docker/volumes': 'Docker volumes',
  '/var/lib/docker/containers': "containers' logs",
  '/var/lib/docker/buildkit': 'build cache',
  '/var/lib/containerd': "containerd's image store",
  '/var/lib/postgresql': "Postgres's data: every database here",
  '/var/backups/deployer-agent': 'local database backups (Backups page)',
  '/var/log': 'logs',
  '/var/log/journal': 'systemd journal (journalctl --vacuum-size=500M trims it)',
  '/var/cache/apt': 'downloaded packages (apt clean empties it)',
  '/var/lib/snapd': 'snap packages',
  '/snap': 'snap packages',
  '/opt/deployer': "App Deployer's deployments, sites and Caddy",
  '/usr': 'installed programs',
  '/home': "users' home folders",
  '/root': "root's home folder",
  '/swap.img': 'swap file',
  '/swapfile': 'swap file',
}
const hint = (path: string) => HINTS[path] ?? null

const share = (v: number, of: number) => (of > 0 ? Math.max(0.5, Math.min(100, (v / of) * 100)) : 0)
const showAllFiles = ref(false)
const files = computed(() => (scan.value?.biggest ?? []).slice(0, showAllFiles.value ? 40 : 10))
const fsPct = (used: number, size: number) => (size ? Math.round((used / size) * 100) : 0)
</script>

<template>
  <Card
    title="Disk"
    description="How full each disk is and what takes the space. Read live by the agent; a scan walks one disk to find its biggest folders and files."
    flush
  >
    <template #actions>
      <Button size="sm" variant="ghost" :loading="q.isFetching.value" title="Read it again now" @click="q.refetch()"><RefreshCw class="size-3.5" /></Button>
    </template>
    <p v-if="q.error.value" class="px-4 py-3 text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
    <template v-else-if="q.data.value">
      <p v-if="q.data.value.blocked" class="px-4 py-3 text-sm text-fg-muted">{{ q.data.value.blocked }}</p>
      <p v-else-if="q.data.value.error" class="px-4 py-3 text-sm text-bad">Couldn't read it: {{ q.data.value.error }}</p>
      <template v-else-if="disk">
        <div class="grid gap-4 border-b border-border px-4 py-3 sm:grid-cols-2 lg:grid-cols-3">
          <div v-for="f in disk.filesystems" :key="f.mount" class="flex items-start gap-3">
            <Donut :title="f.mount" :used="f.used" :total="f.used + f.free" :format="bytes" />
            <div class="min-w-0 pt-1 text-xs text-fg-muted">
              <p class="truncate font-mono" :title="f.device">{{ f.device }} · {{ f.type }}</p>
              <p class="tabular">{{ bytes(f.free) }} free of {{ bytes(f.size) }}</p>
              <p v-if="f.inodes && f.inodesUsed / f.inodes > 0.5" class="tabular" :class="f.inodesUsed / f.inodes > 0.9 ? 'text-bad' : 'text-warn'">
                {{ fsPct(f.inodesUsed, f.inodes) }}% of file slots (inodes) used
              </p>
              <Button
                class="mt-2"
                size="sm"
                variant="secondary"
                :disabled="scanState?.running"
                :loading="start.isPending.value && start.variables.value === f.mount"
                @click="start.mutate(f.mount)"
              >
                <Search class="size-3.5" /> Find what's big
              </Button>
            </div>
          </div>
          <p v-if="!disk.filesystems.length" class="text-sm text-fg-muted">No disks found.</p>
        </div>

        <div v-if="disk.docker?.length" class="overflow-x-auto border-b border-border">
          <table class="w-full text-sm">
            <thead class="text-left text-xs text-fg-muted">
              <tr>
                <th class="px-4 py-2 font-medium">Docker</th>
                <th class="px-4 py-2 text-right font-medium">Count</th>
                <th class="px-4 py-2 text-right font-medium">In use</th>
                <th class="px-4 py-2 text-right font-medium">Size</th>
                <th class="px-4 py-2 text-right font-medium" title="What isn't used by any container: unused images, stopped containers, unused volumes, build cache">Reclaimable</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border">
              <tr v-for="d in disk.docker" :key="d.Type">
                <td class="px-4 py-2">{{ d.Type }}</td>
                <td class="tabular px-4 py-2 text-right">{{ d.TotalCount }}</td>
                <td class="tabular px-4 py-2 text-right">{{ d.Active }}</td>
                <td class="tabular px-4 py-2 text-right">{{ d.Size }}</td>
                <td class="tabular px-4 py-2 text-right">{{ d.Reclaimable }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="disk.docker?.length || unused.length" class="border-b border-border px-4 py-3 text-sm">
          <div class="flex flex-wrap items-center gap-3">
            <div class="min-w-0 flex-1">
              <p>
                <span class="font-medium">{{ unused.length }} unused image{{ unused.length === 1 ? '' : 's' }}</span>
                <span v-if="imagesRow" class="text-fg-muted"> · {{ imagesRow.Reclaimable }} can be freed</span>
              </p>
              <p class="text-xs text-fg-muted">
                Images no container uses, running or stopped. Each deployment keeps its current image and the previous release's, for going back.
              </p>
            </div>
            <Button
              v-if="disk.canPrune"
              size="sm"
              variant="secondary"
              :disabled="!unused.length || pruning"
              :loading="prune.isPending.value || pruning"
              @click="askPrune"
            >
              <Trash2 class="size-3.5" /> Remove unused images
            </Button>
            <span v-else class="text-xs text-fg-muted">Removing them needs agent {{ disk.pruneSince }}.</span>
          </div>
          <p v-if="prune.error.value" class="mt-2 text-xs text-bad">{{ errorMessage(prune.error.value) }}</p>
          <p v-if="disk.prune" class="mt-2 text-xs" :class="disk.prune.status === 'failed' ? 'text-bad' : 'text-fg-muted'">
            <template v-if="disk.prune.status === 'running'">Removing images, started {{ ago(disk.prune.createdAt) }}…</template>
            <template v-else-if="disk.prune.status === 'failed'">Removing images failed {{ ago(disk.prune.finishedAt) }}: {{ disk.prune.error }}</template>
            <template v-else>
              Last removal {{ ago(disk.prune.finishedAt) }}: {{ disk.prune.removed }} image{{ disk.prune.removed === 1 ? '' : 's' }}, {{ disk.prune.reclaimed ?? '0B' }} freed.
            </template>
          </p>
          <p v-if="disk.unused.error" class="mt-2 text-xs text-bad">Couldn't list the images: {{ disk.unused.error }}</p>
          <template v-if="unused.length">
            <button class="mt-2 text-xs text-fg-muted hover:underline" @click="showImages = !showImages">
              {{ showImages ? 'Hide them' : 'Show them' }}
            </button>
            <ul v-if="showImages" class="mt-1 space-y-1">
              <li v-for="i in unused" :key="i.id" class="flex items-baseline gap-3 text-xs">
                <span class="tabular w-16 shrink-0 text-right font-medium">{{ bytes(i.sizeBytes) }}</span>
                <span class="min-w-0 flex-1 truncate font-mono" :title="i.tags.join(', ') || i.id">{{ imageName(i) }}</span>
                <span class="shrink-0 text-fg-muted">built {{ ago(i.created) }}</span>
              </li>
            </ul>
            <p v-if="showImages && unused.length > 1" class="mt-1 text-xs text-fg-muted">Images share layers, so these sizes add up to more than removing them frees.</p>
          </template>
        </div>
        <p v-if="disk.dockerError" class="border-b border-border px-4 py-2 text-xs text-fg-muted">Docker: {{ disk.dockerError }}</p>

        <p v-if="start.error.value" class="px-4 py-3 text-sm text-bad">{{ errorMessage(start.error.value) }}</p>
        <div v-if="scanState?.running" class="px-4 py-3 text-sm text-fg-muted">
          Scanning <span class="font-mono">{{ scanState.path }}</span>, started {{ ago(scanState.startedAt) }}. A big disk takes a few minutes.
        </div>
        <p v-else-if="scanState?.error" class="px-4 py-3 text-sm text-bad">The scan of {{ scanState.path }} failed: {{ scanState.error }}</p>

        <template v-if="scan && current">
          <div class="flex flex-wrap items-center gap-x-1 gap-y-1 border-b border-border px-4 py-2 text-sm">
            <template v-for="(n, i) in nodes" :key="i">
              <ChevronRight v-if="i > 0" class="size-3.5 text-fg-muted" />
              <button
                class="font-mono text-xs hover:underline"
                :class="i === nodes.length - 1 ? 'font-semibold' : 'text-fg-muted'"
                @click="trail = trail.slice(0, i)"
              >
                {{ i === 0 ? scan.path : n.n }}
              </button>
            </template>
            <span class="ml-auto text-xs text-fg-muted">
              {{ bytes(current.s) }} · {{ current.f.toLocaleString() }} files · scanned {{ ago(scan.scannedAt) }} in {{ Math.round(scan.ms / 1000) }} s
            </span>
          </div>
          <p v-if="scan.stopped" class="border-b border-border px-4 py-2 text-xs text-warn">The scan ran out of time (4 minutes): these figures are what it read by then.</p>
          <ul class="divide-y divide-border text-sm">
            <li v-for="k in current.k ?? []" :key="k.n">
              <button class="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-muted/60" @click="trail = [...trail, k.n]">
                <Folder class="size-4 shrink-0 text-fg-muted" />
                <span class="min-w-0 flex-1">
                  <span class="block truncate font-mono text-xs">{{ k.n }}</span>
                  <span v-if="hint(join(currentPath, k.n))" class="block truncate text-xs text-fg-muted">{{ hint(join(currentPath, k.n)) }}</span>
                </span>
                <span class="hidden h-1.5 w-32 overflow-hidden rounded-full bg-muted sm:block">
                  <span class="block h-full rounded-full bg-accent" :style="{width: `${share(k.s, current.s)}%`}" />
                </span>
                <span class="tabular w-20 text-right">{{ bytes(k.s) }}</span>
                <ChevronRight class="size-4 shrink-0" :class="k.k?.length ? 'text-fg-muted' : 'invisible'" />
              </button>
            </li>
            <li v-if="current.h" class="flex items-center gap-3 px-4 py-2 text-fg-muted">
              <span class="flex-1 text-xs">Files directly in this folder</span>
              <span class="tabular w-20 text-right">{{ bytes(current.h) }}</span>
              <span class="size-4" />
            </li>
            <li v-if="current.o" class="flex items-center gap-3 px-4 py-2 text-fg-muted">
              <span class="flex-1 text-xs">{{ current.on }} smaller folder{{ current.on === 1 ? '' : 's' }}</span>
              <span class="tabular w-20 text-right">{{ bytes(current.o) }}</span>
              <span class="size-4" />
            </li>
          </ul>
          <div v-if="files.length" class="border-t border-border px-4 py-3">
            <p class="mb-1 text-xs font-medium text-fg-muted">Biggest files on {{ scan.path }}</p>
            <ul class="space-y-1">
              <li v-for="f in files" :key="f.path" class="flex items-baseline gap-3 text-xs">
                <span class="tabular w-16 shrink-0 text-right font-medium">{{ bytes(f.size) }}</span>
                <span class="min-w-0 flex-1 truncate font-mono" :title="f.path">{{ f.path }}</span>
                <span class="shrink-0 text-fg-muted" :title="dateTime(new Date(f.modified * 1000))">changed {{ ago(new Date(f.modified * 1000)) }}</span>
              </li>
            </ul>
            <button v-if="(scan.biggest?.length ?? 0) > 10" class="mt-2 text-xs text-fg-muted hover:underline" @click="showAllFiles = !showAllFiles">
              {{ showAllFiles ? 'Show fewer' : `Show all ${scan.biggest?.length}` }}
            </button>
          </div>
          <p v-if="scan.unread || scan.mounts?.length" class="border-t border-border px-4 py-2 text-xs text-fg-muted">
            <template v-if="scan.mounts?.length">Other disks inside it are left out ({{ scan.mounts.slice(0, 5).join(', ') }}<template v-if="scan.mounts.length > 5">, …</template>). </template>
            <template v-if="scan.unread">{{ scan.unread }} folder{{ scan.unread === 1 ? '' : 's' }} or file{{ scan.unread === 1 ? '' : 's' }} couldn't be read.</template>
          </p>
        </template>
        <p v-else-if="!scanState" class="px-4 py-3 text-sm text-fg-muted">Press "Find what's big" on a disk to see which folders and files take its space.</p>
      </template>
    </template>
    <p v-else class="px-4 py-3 text-sm text-fg-muted">Reading…</p>
  </Card>
</template>
