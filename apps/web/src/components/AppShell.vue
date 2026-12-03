<script setup lang="ts">
import {useRouter} from 'vue-router'
import {useQuery} from '@tanstack/vue-query'
import {LayoutDashboard, Users, Server, Database, Settings, ScrollText, LogOut, ShieldAlert, ArrowRightLeft, Rocket, Bell, ChartLine, Bug, Eraser, ListChecks} from 'lucide-vue-next'
import {trpc} from '@/lib/trpc'
import {authClient} from '@/lib/auth'

const router = useRouter()
const me = useQuery({queryKey: ['me'], queryFn: () => trpc.me.query()})
const firing = useQuery({queryKey: ['alerts.firing'], queryFn: () => trpc.alerts.firing.query(), refetchInterval: 30_000})

const nav = [
  {to: '/', label: 'Overview', icon: LayoutDashboard, exact: true},
  {to: '/clients', label: 'Clients', icon: Users},
  {to: '/servers', label: 'Servers', icon: Server},
  {to: '/alerts', label: 'Alerts', icon: Bell},
  {to: '/tasks', label: 'Tasks', icon: ListChecks},
  {to: '/errors', label: 'Errors', icon: Bug},
  {to: '/analytics', label: 'Analytics', icon: ChartLine},
  {to: '/rollouts', label: 'Rollouts', icon: Rocket},
  {to: '/migrations', label: 'Migrations', icon: ArrowRightLeft},
  {to: '/cleanup', label: 'Cleanup', icon: Eraser},
  {to: '/clusters', label: 'DB clusters', icon: Database},
  {to: '/audit', label: 'Audit log', icon: ScrollText},
  {to: '/settings', label: 'Settings', icon: Settings},
]

async function signOut() {
  await authClient.signOut()
  router.push({name: 'login'})
}
</script>

<template>
  <div class="flex min-h-screen">
    <aside class="sticky top-0 flex h-screen w-56 shrink-0 flex-col border-r border-border bg-panel">
      <div class="flex h-14 items-center gap-2 px-4">
        <img src="/favicon.svg" alt="" class="size-6" />
        <span class="font-semibold">VEC Deploy</span>
      </div>
      <nav class="flex-1 space-y-0.5 px-2">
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
          <span class="truncate text-xs text-fg-muted">{{ me.data.value?.email }}</span>
          <button class="rounded p-1 text-fg-muted hover:bg-muted" aria-label="Sign out" title="Sign out" @click="signOut">
            <LogOut class="size-4" />
          </button>
        </div>
      </div>
    </aside>
    <main class="min-w-0 flex-1 px-8 py-6">
      <RouterView />
    </main>
  </div>
</template>
