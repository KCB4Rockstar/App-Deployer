<script setup lang="ts">
// Ctrl+K (or /): jump straight to any page, client, server or setting by typing part of its name.
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Component} from 'vue'
import {useRouter} from 'vue-router'
import {useQuery} from '@tanstack/vue-query'
import {DialogRoot, DialogPortal, DialogOverlay, DialogContent, DialogTitle} from 'reka-ui'
import {Search, Users, Server, Database, Settings} from 'lucide-vue-next'
import {trpc} from '@/lib/trpc'

const props = defineProps<{pages: {to: string; label: string; icon: Component}[]}>()
const open = defineModel<boolean>('open', {required: true})
const router = useRouter()
const text = ref('')
const active = ref(0)
const input = ref<HTMLInputElement | null>(null)

const enabled = computed(() => open.value)
const deployments = useQuery({queryKey: ['deployments.list'], queryFn: () => trpc.deployments.list.query(), enabled})
const found = useQuery({queryKey: ['dns.discovery'], queryFn: () => trpc.dns.discovery.query({fresh: false}), enabled})
const servers = useQuery({queryKey: ['servers.list'], queryFn: () => trpc.servers.list.query(), enabled})
const clusters = useQuery({queryKey: ['clusters.list'], queryFn: () => trpc.clusters.list.query(), enabled})

type Item = {key: string; label: string; hint: string; to: string; icon: Component; words: string}
const SETTINGS = [
  ['components', 'Components'],
  ['deploy', 'Deploy: registry, release notes, backups, shared environment'],
  ['providers', 'Providers & DNS'],
  ['alerts', 'Alerts: channels and rules'],
  ['security', 'Security: passkeys, authenticator'],
] as const

const all = computed<Item[]>(() => {
  const out: Item[] = props.pages.map((p) => ({key: `page:${p.to}`, label: p.label, hint: 'Page', to: p.to, icon: p.icon, words: p.label}))
  const managed = new Set<string>()
  for (const d of deployments.data.value ?? []) {
    managed.add(d.codename)
    out.push({key: `client:${d.codename}`, label: d.codename, hint: `Client · ${d.displayName ?? ''}`.trim(), to: `/clients/${d.codename}`, icon: Users, words: `${d.codename} ${d.displayName ?? ''}`})
  }
  for (const c of found.data.value?.result?.clients ?? []) {
    if (managed.has(c.codename)) continue
    out.push({key: `found:${c.codename}`, label: c.codename, hint: 'Client on pm2', to: `/clients/found/${c.codename}`, icon: Users, words: `${c.codename} ${c.hostnames.map((h) => h.hostname).join(' ')}`})
  }
  for (const s of servers.data.value ?? [])
    out.push({key: `server:${s.id}`, label: s.name, hint: s.kind === 'local' ? `Local server · ${s.location ?? ''}` : `Cloud server · ${s.publicIp ?? ''}`, to: `/servers/${s.id}`, icon: Server, words: `${s.name} ${s.publicIp ?? ''} ${s.location ?? ''} ${s.kind === 'local' ? 'local' : 'cloud'}`})
  for (const c of clusters.data.value ?? [])
    out.push({key: `cluster:${c.id}`, label: c.name, hint: 'Database cluster', to: '/clusters', icon: Database, words: c.name})
  for (const [tab, label] of SETTINGS) out.push({key: `settings:${tab}`, label: `Settings: ${label}`, hint: 'Settings', to: `/settings/${tab}`, icon: Settings, words: label})
  return out
})

/** Every typed word must appear; names that start with the text come first. */
const results = computed(() => {
  const t = text.value.trim().toLowerCase()
  if (!t) return all.value.filter((i) => i.hint === 'Page').slice(0, 20)
  const words = t.split(/\s+/)
  return all.value
    .filter((i) => {
      const hay = `${i.label} ${i.words} ${i.hint}`.toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    .sort((a, b) => Number(!a.label.toLowerCase().startsWith(t)) - Number(!b.label.toLowerCase().startsWith(t)) || a.label.length - b.label.length)
    .slice(0, 30)
})
watch(results, () => (active.value = 0))
watch(open, async (v) => {
  if (!v) return
  text.value = ''
  await nextTick()
  input.value?.focus()
})

function go(i: Item | undefined) {
  if (!i) return
  open.value = false
  void router.push(i.to)
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'ArrowDown') active.value = Math.min(results.value.length - 1, active.value + 1)
  else if (e.key === 'ArrowUp') active.value = Math.max(0, active.value - 1)
  else if (e.key === 'Enter') go(results.value[active.value])
  else return
  e.preventDefault()
  void nextTick(() => document.getElementById(`qj-${active.value}`)?.scrollIntoView({block: 'nearest'}))
}

function globalKey(e: KeyboardEvent) {
  const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName))
  if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing)) {
    e.preventDefault()
    open.value = true
  }
}
onMounted(() => window.addEventListener('keydown', globalKey))
onBeforeUnmount(() => window.removeEventListener('keydown', globalKey))
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-40 bg-black/40" />
      <DialogContent class="fixed top-[12vh] left-1/2 z-50 w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 overflow-hidden rounded-lg border border-border bg-panel shadow-xl">
        <DialogTitle class="sr-only">Go to</DialogTitle>
        <div class="flex items-center gap-2 border-b border-border px-3">
          <Search class="size-4 text-fg-muted" />
          <input
            ref="input"
            v-model="text"
            class="h-11 flex-1 bg-transparent text-sm outline-none"
            placeholder="Go to a client, server, page or setting…"
            role="combobox"
            aria-expanded="true"
            aria-controls="qj-list"
            :aria-activedescendant="results.length ? `qj-${active}` : undefined"
            @keydown="onKey"
          />
          <kbd class="rounded border border-border px-1.5 text-[10px] text-fg-muted">Esc</kbd>
        </div>
        <ul id="qj-list" role="listbox" class="max-h-[50vh] overflow-y-auto p-1">
          <li
            v-for="(i, n) in results"
            :id="`qj-${n}`"
            :key="i.key"
            role="option"
            :aria-selected="n === active"
            :class="['flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm', n === active ? 'bg-muted' : '']"
            @mousemove="active = n"
            @click="go(i)"
          >
            <component :is="i.icon" class="size-4 shrink-0 text-fg-muted" />
            <span class="truncate">{{ i.label }}</span>
            <span class="ml-auto shrink-0 truncate text-xs text-fg-muted">{{ i.hint }}</span>
          </li>
          <li v-if="!results.length" class="px-2.5 py-3 text-sm text-fg-muted">Nothing matches “{{ text }}”.</li>
        </ul>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
