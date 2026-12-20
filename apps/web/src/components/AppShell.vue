<script setup lang="ts">
import {computed, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {useIsFetching, useQuery} from '@tanstack/vue-query'
import {LayoutDashboard, Boxes, Server, Database, Settings, ScrollText, LogOut, ShieldAlert, Rocket, Bell, ChartLine, Bug, ListChecks, Search, Menu, X, Tag, Archive} from 'lucide-vue-next'
import {trpc} from '@/lib/trpc'
import {authClient} from '@/lib/auth'
import QuickJump from '@/components/QuickJump.vue'
import PageSections from '@/components/PageSections.vue'
import {queryErrors} from '@/lib/queryErrors'

const router = useRouter()
const route = useRoute()
const me = useQuery({queryKey: ['me'], queryFn: () => trpc.me.query()})
const firing = useQuery({queryKey: ['alerts.firing'], queryFn: () => trpc.alerts.firing.query(), refetchInterval: 30_000})

const nav = [
  {to: '/', label: 'Overview', icon: LayoutDashboard, exact: true},
  {to: '/apps', label: 'Apps', icon: Boxes},
  {to: '/servers', label: 'Servers', icon: Server},
  {to: '/alerts', label: 'Alerts', icon: Bell},
  {to: '/tasks', label: 'Tasks', icon: ListChecks},
  {to: '/errors', label: 'Errors', icon: Bug},
  {to: '/analytics', label: 'Analytics', icon: ChartLine},
  {to: '/releases', label: 'Releases', icon: Tag},
  {to: '/rollouts', label: 'Rollouts', icon: Rocket},
  {to: '/clusters', label: 'DB clusters', icon: Database},
  {to: '/backups', label: 'Backups', icon: Archive},
  {to: '/audit', label: 'Audit log', icon: ScrollText},
  {to: '/settings', label: 'Settings', icon: Settings},
]

const jumping = ref(false)
/** Something on the page is loading for the first time (background refreshes don't count). */
const firstLoads = useIsFetching({predicate: (q) => q.state.data === undefined})
const errors = computed(() => [...new Set(queryErrors.values())].slice(0, 3))
const menuOpen = ref(false)
const pageEl = ref<HTMLElement | null>(null)
watch(
  () => route.path,
  () => {
    menuOpen.value = false
    queryErrors.clear()
  },
)
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

async function signOut() {
  await authClient.signOut()
  router.push({name: 'login'})
}
</script>

<template>
  <div class="flex min-h-screen">
    <!-- Narrow screens: a top bar, and the sidebar slides in over the page. -->
    <header class="fixed inset-x-0 top-0 z-30 flex h-12 items-center gap-2 border-b border-border bg-panel px-3 md:hidden">
      <button class="rounded p-1.5 hover:bg-muted" aria-label="Menu" @click="menuOpen = true"><Menu class="size-5" /></button>
      <img src="/favicon.svg" alt="" class="size-5" />
      <span class="font-semibold">App Deployer</span>
      <button class="ml-auto rounded p-1.5 hover:bg-muted" aria-label="Go to" @click="jumping = true"><Search class="size-5" /></button>
    </header>
    <div v-if="menuOpen" class="fixed inset-0 z-40 bg-black/40 md:hidden" @click="menuOpen = false" />
    <aside
      :class="[
        'fixed inset-y-0 left-0 z-50 flex h-screen w-56 shrink-0 flex-col border-r border-border bg-panel transition-transform md:sticky md:top-0 md:z-auto md:translate-x-0',
        menuOpen ? 'translate-x-0' : '-translate-x-full',
      ]"
    >
      <div class="flex h-14 items-center gap-2 px-4">
        <img src="/favicon.svg" alt="" class="size-6" />
        <span class="font-semibold">App Deployer</span>
        <button class="ml-auto rounded p-1 text-fg-muted hover:bg-muted md:hidden" aria-label="Close menu" @click="menuOpen = false"><X class="size-4" /></button>
      </div>
      <button
        class="mx-2 mb-2 flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-left text-sm text-fg-muted hover:bg-muted hover:text-fg"
        @click="jumping = true"
      >
        <Search class="size-4" />Go to…
        <kbd class="ml-auto rounded border border-border px-1 text-[10px]">{{ isMac ? '⌘' : 'Ctrl' }} K</kbd>
      </button>
      <nav class="flex-1 space-y-0.5 overflow-y-auto px-2">
        <RouterLink
          v-for="item in nav"
          :key="item.to"
          v-slot="{href, navigate, isActive, isExactActive}"
          :to="item.to"
          custom
        >
          <a
            :href="href"
            :class="[
              'flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm',
              (item.exact ? isExactActive : isActive) ? 'bg-muted font-medium' : 'text-fg-muted hover:bg-muted hover:text-fg',
            ]"
            @click="navigate"
          >
            <component :is="item.icon" class="size-4" />
            {{ item.label }}
            <span
              v-if="item.to === '/alerts' && firing.data.value?.length"
              class="tabular ml-auto rounded-full bg-bad px-1.5 text-[11px] leading-4 font-medium text-white"
              :title="`${firing.data.value.length} going on now`"
            >{{ firing.data.value.length }}</span>
          </a>
        </RouterLink>
      </nav>
      <div class="border-t border-border p-3">
        <RouterLink
          v-if="me.data.value && !me.data.value.twoFactorEnabled && !me.data.value.passkeys"
          to="/settings/security"
          class="mb-2 flex items-start gap-2 rounded-md bg-warn/12 p-2 text-xs text-warn"
        >
          <ShieldAlert class="mt-0.5 size-3.5 shrink-0" />
          Add a passkey or authenticator app.
        </RouterLink>
        <div class="flex items-center justify-between gap-2">
          <span class="truncate text-xs text-fg-muted">{{ me.data.value?.username ?? me.data.value?.name }}</span>
          <button class="rounded p-1 text-fg-muted hover:bg-muted" aria-label="Sign out" title="Sign out" @click="signOut">
            <LogOut class="size-4" />
          </button>
        </div>
        <p v-if="me.data.value" class="tabular mt-1 text-[11px] text-fg-muted" title="This dashboard's version">
          App Deployer {{ me.data.value.version ? `v${me.data.value.version}` : '(development)' }}
        </p>
      </div>
    </aside>
    <div v-if="firstLoads > 0" class="fixed inset-x-0 top-0 z-[60] h-0.5 overflow-hidden" role="progressbar" aria-label="Loading">
      <div class="h-full w-1/3 animate-[loading_1.2s_ease-in-out_infinite] bg-fg-muted" />
    </div>
    <main class="flex min-w-0 flex-1 gap-8 px-4 pt-16 pb-6 md:px-8 md:pt-6">
      <div ref="pageEl" class="min-w-0 flex-1">
      <div v-if="errors.length" class="mb-4 flex items-start gap-3 rounded-md border border-bad/40 bg-bad/8 p-3 text-sm" role="alert">
        <div class="min-w-0 flex-1">
          <p class="font-medium text-bad">Some of this page couldn't load</p>
          <p v-for="e in errors" :key="e" class="mt-0.5 text-xs break-words text-fg-muted">{{ e }}</p>
        </div>
        <button class="rounded p-1 text-fg-muted hover:bg-muted" aria-label="Dismiss" @click="queryErrors.clear()"><X class="size-4" /></button>
      </div>
      <RouterView />
      </div>
      <PageSections :root="pageEl" />
    </main>
    <QuickJump v-model:open="jumping" :pages="nav" />
  </div>
</template>
