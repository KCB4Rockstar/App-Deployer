<script setup lang="ts">
import {computed, ref} from 'vue'
import {useQuery, useQueryClient} from '@tanstack/vue-query'
import {RefreshCw, AlertTriangle} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes} from '@/lib/format'
import PageHeader from '@/components/PageHeader.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Empty from '@/components/ui/Empty.vue'
import Input from '@/components/ui/Input.vue'

const qc = useQueryClient()
const fresh = ref(false)
const q = useQuery({
  queryKey: ['dns.discovery'],
  queryFn: async () => {
    const r = await trpc.dns.discovery.query({fresh: fresh.value})
    fresh.value = false
    return r
  },
})
function reload() {
  fresh.value = true
  qc.invalidateQueries({queryKey: ['dns.discovery']})
}

const filter = ref('')
const onlyIssues = ref(false)
const data = computed(() => q.data.value)
const serverName = computed(() => new Map((data.value?.servers ?? []).map((s) => [s.id, s.name])))
const clients = computed(() =>
  (data.value?.result?.clients ?? []).filter(
    (c) =>
      c.codename.includes(filter.value.toLowerCase().trim()) &&
      (!onlyIssues.value || c.hostnames.some((h) => h.issues.length)),
  ),
)
const issueCount = computed(
  () => (data.value?.result?.clients ?? []).filter((c) => c.hostnames.some((h) => h.issues.length)).length,
)
</script>

<template>
  <PageHeader
    title="Clients"
    :description="data?.zone ? `Built from ${data.zone} DNS records, each server's nginx sites and pm2 processes. Nothing is changed.` : undefined"
  >
    <span v-if="data?.fetchedAt" class="text-xs text-fg-muted">DNS read {{ ago(data.fetchedAt) }}</span>
    <Button variant="secondary" :loading="q.isFetching.value" @click="reload"><RefreshCw class="size-4" />Refresh</Button>
  </PageHeader>

  <p v-if="q.error.value" class="text-sm text-bad">{{ errorMessage(q.error.value) }}</p>
  <Card v-else-if="data && !data.zone" flush>
    <Empty title="No base DNS zone yet" body="Add your DigitalOcean account and the varion.one zone so the dashboard can read its records.">
      <RouterLink to="/settings/providers"><Button>Open settings</Button></RouterLink>
    </Empty>
  </Card>

  <template v-else-if="data?.result">
    <div class="mb-4 flex items-center gap-3">
      <div class="w-64"><Input v-model="filter" placeholder="Filter by codename" /></div>
      <label class="flex items-center gap-2 text-sm">
        <input v-model="onlyIssues" type="checkbox" class="accent-current" />
        Only clients with issues <Badge :tone="issueCount ? 'warn' : 'neutral'">{{ issueCount }}</Badge>
      </label>
      <span class="ml-auto text-xs text-fg-muted">{{ data.result.clients.length }} clients</span>
    </div>

    <div class="space-y-3">
      <Card v-for="c in clients" :key="c.codename" flush>
        <div class="flex items-center justify-between border-b border-border px-4 py-2.5">
          <div class="flex items-center gap-2">
            <span class="font-semibold">{{ c.codename }}</span>
            <Badge v-for="sid in c.serverIds" :key="sid">{{ serverName.get(sid) }}</Badge>
          </div>
          <Badge v-if="c.hostnames.some((h) => h.issues.length)" tone="warn"><AlertTriangle class="size-3" />needs a look</Badge>
        </div>
        <table class="w-full text-sm">
          <tbody>
            <tr v-for="h in c.hostnames" :key="h.hostname" class="border-b border-border align-top last:border-0">
              <td class="w-72 px-4 py-2">
                <div class="font-mono text-xs">{{ h.hostname }}</div>
                <div class="mt-0.5 text-xs text-fg-muted">{{ h.componentKey ?? 'unknown component' }}</div>
              </td>
              <td class="px-4 py-2 font-mono text-xs">
                <span v-if="h.nginx?.proxyPass">→ {{ h.nginx.proxyPass }}</span>
                <span v-else-if="h.nginx?.root" class="text-fg-muted">{{ h.nginx.root }}</span>
                <span v-else class="text-fg-muted">{{ h.dns.type }} {{ h.dns.data }}</span>
              </td>
              <td class="px-4 py-2">
                <template v-if="h.pm2">
                  <Badge :tone="h.pm2.status === 'online' ? 'ok' : 'bad'">{{ h.pm2.name }} · {{ h.pm2.status }}</Badge>
                  <span class="ml-2 text-xs text-fg-muted">{{ bytes(h.pm2.memoryBytes) }}, {{ h.pm2.restarts }} restarts</span>
                </template>
              </td>
              <td class="px-4 py-2 text-right">
                <div v-for="i in h.issues" :key="i" class="text-xs text-warn">{{ i }}</div>
              </td>
            </tr>
          </tbody>
        </table>
      </Card>
    </div>

    <div class="mt-8 grid grid-cols-2 gap-4">
      <Card title="nginx sites without a DNS record here" :description="`${data.result.nginxWithoutDns.length} hostnames: usually custom domains, or leftovers.`" flush>
        <ul class="max-h-72 overflow-y-auto text-sm">
          <li v-for="x in data.result.nginxWithoutDns" :key="x.serverId + x.hostname" class="flex justify-between gap-3 border-b border-border px-4 py-1.5 last:border-0">
            <span class="font-mono text-xs">{{ x.hostname }}</span>
            <span class="text-xs text-fg-muted">{{ serverName.get(x.serverId) }}</span>
          </li>
        </ul>
      </Card>
      <Card title="pm2 processes no site points at" :description="`${data.result.pm2WithoutSite.length} processes: workers, tunnels, or leftovers.`" flush>
        <ul class="max-h-72 overflow-y-auto text-sm">
          <li v-for="x in data.result.pm2WithoutSite" :key="x.serverId + x.name" class="flex justify-between gap-3 border-b border-border px-4 py-1.5 last:border-0">
            <span>{{ x.name }} <span class="font-mono text-xs text-fg-muted">{{ x.port ?? '' }}</span></span>
            <span class="flex items-center gap-2 text-xs text-fg-muted">
              <Badge :tone="x.status === 'online' ? 'ok' : 'bad'">{{ x.status }}</Badge>{{ serverName.get(x.serverId) }}
            </span>
          </li>
        </ul>
      </Card>
    </div>
  </template>
</template>
