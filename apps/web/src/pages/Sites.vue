<script setup lang="ts">
// Static sites uploaded as zips, each served by its server's Caddy under its own address.
import {computed, ref} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {ExternalLink, Plus} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
import {matches, useSearchParam} from '@/lib/search'
import PageHeader from '@/components/PageHeader.vue'
import SearchBox from '@/components/SearchBox.vue'
import SiteDeployModal from '@/components/SiteDeployModal.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'

const sites = useQuery({queryKey: ['sites.list'], queryFn: () => trpc.sites.list.query(), refetchInterval: 30_000})
const search = useSearchParam()
const shown = computed(() => (sites.data.value ?? []).filter((s) => matches(search.value, s.name, s.code, s.server, ...s.hostnames)))
const tone = (s: string) => (s === 'live' ? 'ok' : s === 'failed' ? 'bad' : 'warn')
const newOpen = ref(false)
</script>

<template>
  <div>
    <PageHeader title="Sites" description="Static sites uploaded as a zip: plain HTML or a built app, served straight from the server's disk.">
        <SearchBox v-model="search" placeholder="Search sites" />
        <Button @click="newOpen = true"><Plus class="size-4" /> Deploy a site</Button>
    </PageHeader>
    <p v-if="sites.error.value" class="text-sm text-bad">{{ errorMessage(sites.error.value) }}</p>
    <Empty
      v-else-if="sites.data.value && !sites.data.value.length"
      title="No sites yet"
      body="Upload a zip of a static site (or of a built app's dist folder) and pick its address."
    >
      <Button @click="newOpen = true"><Plus class="size-4" /> Deploy a site</Button>
    </Empty>
    <Card v-else-if="sites.data.value" flush>
      <table class="w-full text-sm">
        <thead class="text-left text-xs text-fg-muted">
          <tr>
            <th class="px-4 py-2 font-medium">Site</th>
            <th class="px-4 py-2 font-medium">Address</th>
            <th class="px-4 py-2 font-medium">Server</th>
            <th class="px-4 py-2 font-medium">Release</th>
            <th class="px-4 py-2 font-medium">Deployed</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-border">
          <tr v-for="s in shown" :key="s.code">
            <td class="px-4 py-2">
              <RouterLink :to="`/sites/${s.code}`" class="font-medium hover:underline">{{ s.name }}</RouterLink>
              <Badge v-if="s.status !== 'live'" class="ml-2" :tone="tone(s.status)">{{ s.status }}</Badge>
              <span v-if="s.spa" class="ml-2 text-xs text-fg-muted">single-page app</span>
            </td>
            <td class="px-4 py-2">
              <a :href="`https://${s.hostnames[0]}`" target="_blank" rel="noopener" class="inline-flex items-center gap-1 font-mono text-xs hover:underline">
                {{ s.hostnames[0] }}<ExternalLink class="size-3" />
              </a>
            </td>
            <td class="px-4 py-2"><RouterLink :to="`/servers/${s.serverId}`" class="hover:underline">{{ s.server }}</RouterLink></td>
            <td class="tabular px-4 py-2 font-mono text-xs">{{ s.release ?? '—' }}</td>
            <td class="px-4 py-2 text-xs text-fg-muted">{{ s.deployedAt ? ago(s.deployedAt) : 'not yet' }}</td>
          </tr>
          <tr v-if="!shown.length"><td colspan="5" class="px-4 py-3 text-sm text-fg-muted">No site matches.</td></tr>
        </tbody>
      </table>
    </Card>
    <SiteDeployModal v-model:open="newOpen" />
  </div>
</template>
