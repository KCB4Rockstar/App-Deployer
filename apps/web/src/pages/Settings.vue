<script setup lang="ts">
import {computed} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'
import PageHeader from '@/components/PageHeader.vue'
import ComponentsTab from './settings/ComponentsTab.vue'
import DeployTab from './settings/DeployTab.vue'
import ProvidersTab from './settings/ProvidersTab.vue'
import SecurityTab from './settings/SecurityTab.vue'
import AlertsTab from './settings/AlertsTab.vue'
import HostingTab from './settings/HostingTab.vue'
import UsersTab from './settings/UsersTab.vue'

const props = defineProps<{tab?: string}>()
const me = useQuery({queryKey: ['me'], queryFn: () => trpc.me.query()})
const allTabs = [
  {key: 'components', label: 'Apps & components', view: ComponentsTab},
  {key: 'deploy', label: 'Deploy', view: DeployTab},
  {key: 'providers', label: 'Providers & DNS', view: ProvidersTab},
  {key: 'alerts', label: 'Alerts', view: AlertsTab},
  {key: 'security', label: 'Security', view: SecurityTab},
  {key: 'hosting', label: 'Hosting', view: HostingTab},
  {key: 'users', label: 'Users', view: UsersTab, adminOnly: true},
]
// Users is only for the user "admin".
const tabs = computed(() => allTabs.filter((t) => !t.adminOnly || me.data.value?.isAdmin))
const active = computed(() => tabs.value.find((t) => t.key === props.tab) ?? tabs.value[0]!)
</script>

<template>
  <PageHeader title="Settings" />
  <nav class="mb-6 flex gap-1 border-b border-border">
    <RouterLink
      v-for="t in tabs"
      :key="t.key"
      :to="{name: 'settings', params: {tab: t.key}}"
      :class="['-mb-px border-b-2 px-3 py-2 text-sm', active.key === t.key ? 'border-fg font-medium' : 'border-transparent text-fg-muted hover:text-fg']"
    >
      {{ t.label }}
    </RouterLink>
  </nav>
  <component :is="active.view" />
</template>
