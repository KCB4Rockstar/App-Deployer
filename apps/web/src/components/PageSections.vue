<script setup lang="ts">
// "On this page": a list of the page's sections, built from its headings, to jump between them on long pages. A right
// rail on wide screens, a button with a list on narrower ones. Top-level headings (a Card's title, a section's h2)
// are the main entries; headings inside them, and anything marked data-subsection="Name", are indented under them.
// A page in columns marks each with data-section-group; a line separates one column's sections from the next.
// data-subsection-level="3" indents one step further (the clients under each server on the Clients page).
// A level-2 entry with level-3 entries under it folds them away (folded to start with; what's opened is remembered per
// page), with a button to open or fold them all.
// An entry that also has data-subsection-href="/path" opens that page instead of scrolling (the server page's clients).
// It follows what's on screen (data loads in after the page opens) and highlights the section being read.
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {ChevronRight, ListTree, X} from 'lucide-vue-next'

type Entry = {el: HTMLElement; label: string; level: 1 | 2 | 3; href?: string; group?: string; divider?: boolean; parent?: number; folds?: boolean}
const props = defineProps<{root: HTMLElement | null}>()
const route = useRoute()
const router = useRouter()
const entries = ref<Entry[]>([])
const active = ref(-1)
const open = ref(false)
const MIN = 3

function labelOf(h: HTMLElement) {
  // The heading's own text, without counts or badges in it.
  const own = [...h.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? '').join(' ').trim()
  return (own || h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
}

function scan() {
  const root = props.root
  if (!root) return (entries.value = [])
  const found: Entry[] = []
  for (const el of root.querySelectorAll<HTMLElement>('h2, [data-subsection]')) {
    if (el.closest('[role="dialog"], [data-no-sections]')) continue
    if (el.offsetParent === null) continue // hidden
    const sub = el.getAttribute('data-subsection')
    const label = sub ?? labelOf(el)
    if (!label) continue
    const section = sub ? el : (el.closest('section') as HTMLElement | null) ?? el
    const nested = !!section.parentElement?.closest('section')
    const group = el.closest('[data-section-group]')?.getAttribute('data-section-group') ?? undefined
    const deep = el.getAttribute('data-subsection-level') === '3'
    found.push({el: section, label, level: deep ? 3 : sub || nested ? 2 : 1, href: el.getAttribute('data-subsection-href') ?? undefined, group})
  }
  // The same element twice (a section whose h2 and Card title coincide) shows once.
  const unique = found.filter((e, i) => found.findIndex((f) => f.el === e.el) === i)
  let lastTwo = -1
  entries.value = unique.map((e, i) => {
    if (e.level < 3) lastTwo = e.level === 2 ? i : -1
    return {
      ...e,
      divider: i > 0 && e.group !== unique[i - 1]!.group,
      parent: e.level === 3 && lastTwo >= 0 ? lastTwo : undefined,
      folds: e.level === 2 && unique[i + 1]?.level === 3,
    }
  })
  onScroll()
}

// ---- folding: which level-2 entries are open, by label, remembered per page
const openKey = computed(() => `sections.open:${route.path}`)
const opened = ref<Set<string>>(new Set())
function loadOpened() {
  try {
    opened.value = new Set(JSON.parse(localStorage.getItem(openKey.value) ?? '[]') as string[])
  } catch {
    opened.value = new Set()
  }
}
function saveOpened(next: Set<string>) {
  opened.value = next
  localStorage.setItem(openKey.value, JSON.stringify([...next]))
}
function toggle(e: Entry) {
  const next = new Set(opened.value)
  if (!next.delete(e.label)) next.add(e.label)
  saveOpened(next)
}
const foldable = computed(() => entries.value.filter((e) => e.folds))
const allOpen = computed(() => foldable.value.length > 0 && foldable.value.every((e) => opened.value.has(e.label)))
const toggleAll = () => saveOpened(allOpen.value ? new Set() : new Set(foldable.value.map((e) => e.label)))
/** Entries to list (with their index in all entries): those under a folded entry are left out. */
const shown = computed(() =>
  entries.value.map((e, i) => ({e, i})).filter(({e}) => e.parent === undefined || opened.value.has(entries.value[e.parent]!.label)),
)
/** The entry to highlight: the one being read, or the folded entry it's under. */
const highlighted = computed(() => {
  const cur = entries.value[active.value]
  if (cur?.parent !== undefined && !opened.value.has(entries.value[cur.parent]!.label)) return cur.parent
  return active.value
})
watch(openKey, loadOpened, {immediate: true})

let raf = 0
function onScroll() {
  cancelAnimationFrame(raf)
  raf = requestAnimationFrame(() => {
    let cur = -1
    for (const [i, e] of entries.value.entries()) if (e.el.getBoundingClientRect().top <= 140) cur = i
    // At the very bottom the last sections can't reach the top; count them as reached.
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) cur = entries.value.length - 1
    active.value = cur
  })
}

function go(e: Entry) {
  open.value = false
  if (e.href) return void router.push(e.href)
  const top = e.el.getBoundingClientRect().top + window.scrollY - (window.innerWidth < 768 ? 72 : 20)
  window.scrollTo({top, behavior: 'smooth'})
}

let timer: ReturnType<typeof setTimeout> | null = null
const observer = new MutationObserver(() => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(scan, 250)
})
function watchRoot(root: HTMLElement | null) {
  observer.disconnect()
  if (root) observer.observe(root, {childList: true, subtree: true})
  scan()
}
watch(() => props.root, watchRoot)
watch(
  () => route.fullPath,
  () => {
    open.value = false
    void nextTick(scan)
  },
)
onMounted(() => {
  watchRoot(props.root)
  window.addEventListener('scroll', onScroll, {passive: true})
  window.addEventListener('resize', onScroll, {passive: true})
})
onBeforeUnmount(() => {
  observer.disconnect()
  if (timer) clearTimeout(timer)
  window.removeEventListener('scroll', onScroll)
  window.removeEventListener('resize', onScroll)
})
</script>

<template>
  <template v-if="entries.length >= MIN">
    <!-- Wide screens: a rail beside the page. -->
    <nav aria-label="On this page" class="sticky top-6 hidden max-h-[calc(100vh-3rem)] w-48 shrink-0 self-start overflow-y-auto xl:block">
      <p class="mb-2 flex items-center text-xs font-semibold text-fg-muted">
        On this page
        <button v-if="foldable.length" type="button" class="ml-auto font-normal hover:text-fg" @click="toggleAll">{{ allOpen ? 'Fold all' : 'Open all' }}</button>
      </p>
      <ul class="border-l border-border text-[13px]">
        <li v-for="{e, i} in shown" :key="i" :class="['relative', e.divider && '-ml-px mt-2 border-t border-border pt-2']">
          <button
            v-if="e.folds"
            type="button"
            class="absolute top-1 left-1.5 rounded p-0.5 text-fg-muted hover:bg-muted hover:text-fg"
            :aria-label="opened.has(e.label) ? `Fold ${e.label}` : `Open ${e.label}`"
            :aria-expanded="opened.has(e.label)"
            @click="toggle(e)"
          >
            <ChevronRight :class="['size-3 transition-transform', opened.has(e.label) && 'rotate-90']" />
          </button>
          <button
            type="button"
            :class="[
              '-ml-px block w-full truncate border-l py-1 text-left hover:text-fg',
              e.level === 3 ? 'pl-9 text-xs' : e.level === 2 ? 'pl-6 text-xs' : 'pl-3',
              i === highlighted ? 'border-fg font-medium text-fg' : 'border-transparent text-fg-muted',
            ]"
            :title="e.label"
            @click="go(e)"
          >
            {{ e.label }}
          </button>
        </li>
      </ul>
    </nav>
    <!-- Narrower screens: a button that opens the list. -->
    <div class="fixed right-4 bottom-4 z-40 flex flex-col items-end xl:hidden">
      <div v-if="open" class="mb-2 max-h-[60vh] w-64 overflow-y-auto rounded-lg border border-border bg-panel p-2 shadow-lg">
        <div class="mb-1 flex items-center justify-between px-2">
          <span class="text-xs font-semibold text-fg-muted">On this page</span>
          <button type="button" class="rounded p-1 text-fg-muted hover:bg-muted" aria-label="Close" @click="open = false"><X class="size-3.5" /></button>
        </div>
        <div v-for="{e, i} in shown" :key="i" :class="['relative', e.divider && 'mt-1 border-t border-border pt-1']">
          <button
            v-if="e.folds"
            type="button"
            class="absolute top-1.5 left-0 rounded p-0.5 text-fg-muted hover:bg-muted hover:text-fg"
            :aria-label="opened.has(e.label) ? `Fold ${e.label}` : `Open ${e.label}`"
            :aria-expanded="opened.has(e.label)"
            @click="toggle(e)"
          >
            <ChevronRight :class="['size-3 transition-transform', opened.has(e.label) && 'rotate-90']" />
          </button>
          <button
            type="button"
            :class="['block w-full truncate rounded px-2 py-1.5 text-left text-sm hover:bg-muted', e.level === 3 ? 'pl-8 text-xs' : e.level === 2 && 'pl-5 text-xs', i === highlighted ? 'font-medium text-fg' : 'text-fg-muted']"
            @click="go(e)"
          >
            {{ e.label }}
          </button>
        </div>
      </div>
      <button
        type="button"
        class="flex items-center gap-1.5 rounded-full border border-border bg-panel px-3 py-2 text-sm shadow-md hover:bg-muted"
        :aria-expanded="open"
        @click="open = !open"
      >
        <ListTree class="size-4" />Sections
      </button>
    </div>
  </template>
</template>
