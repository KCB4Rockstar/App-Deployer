<script setup lang="ts">
// The live log window (opened by openLog in its own small browser window): what a client's backend writes, asked
// for every 2 seconds and added at the bottom. Errors are shown in red. Scrolling up pauses following; the window
// keeps the last few thousand lines.
import {computed, nextTick, onBeforeUnmount, onMounted, ref} from 'vue'
import {useRoute} from 'vue-router'
import {trpc, errorMessage} from '@/lib/trpc'

const route = useRoute()
const q = route.query as Record<string, string | undefined>
const target = q.d && q.c ? {deploymentId: q.d, component: q.c} : q.s && q.p ? {serverId: q.s, pm2Name: q.p} : null

const MAX_LINES = 5000
type Line = {id: number; s: 'out' | 'err' | 'note'; ts?: string; t: string}
const lines = ref<Line[]>([])
const title = ref('Log')
const status = ref<{text: string; tone: 'ok' | 'warn' | 'bad'}>({text: 'connecting…', tone: 'warn'})
const paused = ref(false)
const follow = ref(true)
const filter = ref('')
const showTime = ref(false)
let cursor = ''
let nextId = 0
let timer: ReturnType<typeof setTimeout> | null = null
let stopped = false
const box = ref<HTMLElement | null>(null)

function add(newLines: Omit<Line, 'id'>[]) {
  if (!newLines.length) return
  const all = lines.value.concat(newLines.map((l) => ({...l, id: nextId++})))
  lines.value = all.length > MAX_LINES ? all.slice(all.length - MAX_LINES) : all
  if (follow.value) void nextTick(() => box.value && (box.value.scrollTop = box.value.scrollHeight))
}

async function poll() {
  if (stopped || !target) return
  if (!paused.value) {
    try {
      const r = await trpc.logs.tail.query({target, cursor})
      title.value = r.title
      document.title = `${r.title} · log`
      if ('error' in r && r.error) {
        status.value = {text: r.error, tone: 'retry' in r && r.retry ? 'warn' : 'bad'}
        if (!('retry' in r && r.retry)) return // nothing will change by asking again
      } else if ('lines' in r) {
        if (r.skipped && cursor) add([{s: 'note', t: '… more was written than one read takes; some lines in between were skipped …'}])
        // Terminal colour codes (nodemon, chalk) would show as raw characters.
        // eslint-disable-next-line no-control-regex
        add(r.lines.map((l) => ({s: l.s, ts: l.ts, t: l.t.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')})))
        cursor = r.cursor
        status.value = {text: `live · ${r.server}`, tone: 'ok'}
      }
    } catch (e) {
      status.value = {text: errorMessage(e), tone: 'bad'}
    }
  }
  timer = setTimeout(poll, 2000)
}

function onScroll() {
  const el = box.value
  if (el) follow.value = el.scrollHeight - el.scrollTop - el.clientHeight < 40
}
function toBottom() {
  follow.value = true
  if (box.value) box.value.scrollTop = box.value.scrollHeight
}
const shown = computed(() => {
  const f = filter.value.trim().toLowerCase()
  return f ? lines.value.filter((l) => l.t.toLowerCase().includes(f)) : lines.value
})
const time = (ts?: string) => (ts ? new Date(ts).toLocaleTimeString([], {hour12: false}) : '')

onMounted(() => {
  if (!target) status.value = {text: 'No log given', tone: 'bad'}
  void poll()
})
onBeforeUnmount(() => {
  stopped = true
  if (timer) clearTimeout(timer)
})
</script>

<template>
  <div class="flex h-screen flex-col bg-[#0b0e14] text-[13px] text-[#d7dae0]">
    <header class="flex items-center gap-3 border-b border-white/10 bg-[#131722] px-3 py-1.5">
      <span class="font-semibold">{{ title }}</span>
      <span
        :class="[
          'inline-flex items-center gap-1.5 text-xs',
          status.tone === 'ok' ? 'text-emerald-400' : status.tone === 'warn' ? 'text-amber-400' : 'text-red-400',
        ]"
      >
        <span :class="['size-1.5 rounded-full', status.tone === 'ok' && !paused ? 'animate-pulse bg-emerald-400' : 'bg-current']" />{{ paused ? 'paused' : status.text }}
      </span>
      <div class="ml-auto flex items-center gap-2 text-xs">
        <input v-model="filter" placeholder="Filter" class="h-6 w-40 rounded border border-white/15 bg-black/30 px-2 text-xs outline-none focus:border-white/40" />
        <label class="flex items-center gap-1 text-white/60"><input v-model="showTime" type="checkbox" />time</label>
        <button type="button" class="rounded border border-white/15 px-2 py-0.5 hover:bg-white/10" @click="paused = !paused">{{ paused ? 'Resume' : 'Pause' }}</button>
        <button type="button" class="rounded border border-white/15 px-2 py-0.5 hover:bg-white/10" @click="lines = []">Clear</button>
      </div>
    </header>
    <div ref="box" class="relative flex-1 overflow-auto px-3 py-2 font-mono leading-[1.45]" @scroll="onScroll">
      <p v-if="!lines.length" class="text-white/40">Waiting for output…</p>
      <div
        v-for="l in shown"
        :key="l.id"
        :class="['break-all whitespace-pre-wrap', l.s === 'err' ? 'text-red-400' : l.s === 'note' ? 'text-amber-400/80 italic' : '']"
      >
        <span v-if="showTime && l.ts" class="mr-2 text-white/35 select-none">{{ time(l.ts) }}</span>{{ l.t }}
      </div>
    </div>
    <button
      v-if="!follow"
      type="button"
      class="absolute right-5 bottom-4 rounded-full bg-white/15 px-3 py-1 text-xs backdrop-blur hover:bg-white/25"
      @click="toBottom"
    >
      ↓ Follow
    </button>
  </div>
</template>
