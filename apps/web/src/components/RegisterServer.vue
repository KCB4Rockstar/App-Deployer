<script setup lang="ts">
import {computed, ref, watch} from 'vue'
import {useMutation, useQuery} from '@tanstack/vue-query'
import {trpc, errorMessage} from '@/lib/trpc'
import Modal from '@/components/ui/Modal.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import CopyBlock from '@/components/ui/CopyBlock.vue'
import Badge from '@/components/ui/Badge.vue'
import ProviderAccountTabs from '@/components/ProviderAccountTabs.vue'

const open = defineModel<boolean>('open', {required: true})
const emit = defineEmits<{registered: []}>()

const providers = useQuery({queryKey: ['providers.list'], queryFn: () => trpc.providers.list.query(), enabled: open})
const accountId = ref('')
const doProvider = computed(() => providers.data.value?.find((p) => p.id === accountId.value))
const kind = ref<'droplet' | 'local'>('local')
const droplets = useQuery({
  queryKey: computed(() => ['providers.droplets', doProvider.value?.id]),
  queryFn: () => trpc.providers.droplets.query({id: doProvider.value!.id}),
  enabled: computed(() => open.value && !!doProvider.value && kind.value === 'droplet'),
})

const form = ref({name: '', publicIp: '', externalId: '', region: '', location: ''})
const os = ref<'linux' | 'windows'>('linux')
const result = ref<{installCommand: string; windowsInstallCommand: string} | null>(null)

watch(open, (v) => {
  if (v) {
    form.value = {name: '', publicIp: '', externalId: '', region: '', location: ''}
    kind.value = 'local'
    os.value = 'linux'
    result.value = null
    register.reset()
  }
})

// A droplet picked from one account isn't kept when another account is shown.
watch(accountId, () => {
  if (form.value.externalId) form.value = {...form.value, name: '', publicIp: '', externalId: '', region: ''}
})
function pick(d: {id: string; name: string; publicIp: string | null; region: string}) {
  form.value = {...form.value, name: d.name, publicIp: d.publicIp ?? '', externalId: d.id, region: d.region}
}

const register = useMutation({
  mutationFn: () =>
    trpc.servers.register.mutate({
      name: form.value.name.trim(),
      kind: kind.value,
      ...(kind.value === 'local'
        ? {location: form.value.location.trim() || undefined}
        : {
            publicIp: form.value.publicIp.trim(),
            ...(form.value.externalId ? {externalId: form.value.externalId, providerId: doProvider.value?.id} : {}),
            ...(form.value.region ? {region: form.value.region} : {}),
          }),
    }),
  onSuccess: (r) => {
    result.value = r
    emit('registered')
  },
})
const tab = 'rounded-md px-3 py-1.5 text-sm'
</script>

<template>
  <Modal v-model:open="open" :title="result ? 'Install the agent' : 'Register a server'" wide>
    <div v-if="result" class="space-y-3">
      <template v-if="kind === 'local'">
        <div class="flex gap-1">
          <button type="button" :class="[tab, os === 'linux' ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']" @click="os = 'linux'">Ubuntu</button>
          <button type="button" :class="[tab, os === 'windows' ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']" @click="os = 'windows'">Windows</button>
        </div>
        <template v-if="os === 'linux'">
          <p class="text-sm">Run this on the machine as a user with sudo. The token is shown only once.</p>
          <CopyBlock :text="result.installCommand" />
        </template>
        <template v-else>
          <p class="text-sm">
            Run this in PowerShell <span class="font-medium">as Administrator</span>. It turns on WSL if needed (that can ask for a restart; run it again
            afterwards), creates its own Ubuntu called <code class="font-mono">vec</code>, and installs the agent inside it. The token is shown only once.
          </p>
          <CopyBlock :text="result.windowsInstallCommand" />
        </template>
        <p class="text-xs text-fg-muted">
          The agent only connects out, to this dashboard. Once it's online, add the deployment's tunnel name on the server's page: the agent installs the
          tunnel and publishes it. Tunnels already set up by hand show there too, with a button to take them over.
        </p>
      </template>
      <template v-else>
        <p class="text-sm">Run this on the server as a user with sudo. The token is shown only once.</p>
        <CopyBlock :text="result.installCommand" />
        <p class="text-xs text-fg-muted">
          The agent runs as a systemd service, connects out to this dashboard, and only reads: system stats,
          <code class="font-mono">pm2 jlist</code> and <code class="font-mono">/etc/nginx/sites-enabled</code>. It doesn't change pm2, nginx or anything else.
        </p>
      </template>
      <div class="flex justify-end"><Button @click="open = false">Done</Button></div>
    </div>

    <form v-else class="space-y-4" @submit.prevent="register.mutate()">
      <div class="flex gap-1">
        <button type="button" :class="[tab, kind === 'droplet' ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']" @click="kind = 'droplet'">
          Cloud server
        </button>
        <button type="button" :class="[tab, kind === 'local' ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']" @click="kind = 'local'">
          Local server
        </button>
      </div>

      <template v-if="kind === 'droplet'">
        <ProviderAccountTabs v-model="accountId" :providers="providers.data.value" />
        <div v-if="droplets.data.value?.length" class="space-y-1.5">
          <p class="text-xs font-medium text-fg-muted">Pick a droplet from {{ doProvider?.name }}</p>
          <div class="max-h-48 overflow-y-auto rounded-md border border-border">
            <button
              v-for="d in droplets.data.value"
              :key="d.id"
              type="button"
              :disabled="d.registered"
              :class="[
                'flex w-full items-center justify-between gap-3 border-b border-border px-3 py-2 text-left text-sm last:border-0',
                d.registered ? 'opacity-50' : 'hover:bg-muted',
                form.externalId === d.id && 'bg-muted',
              ]"
              @click="pick(d)"
            >
              <span class="font-medium">{{ d.name }}</span>
              <span class="flex items-center gap-2 text-xs text-fg-muted">
                <span class="font-mono">{{ d.publicIp }}</span>{{ d.region }}
                <Badge v-if="d.registered">registered</Badge>
              </span>
            </button>
          </div>
        </div>
        <p v-else-if="droplets.isLoading.value" class="text-xs text-fg-muted">Loading droplets…</p>
        <p v-else-if="droplets.error.value" class="text-xs text-bad">{{ errorMessage(droplets.error.value) }}</p>
        <p v-else-if="droplets.data.value" class="text-xs text-fg-muted">{{ doProvider?.name }} has no droplets.</p>
        <p class="text-sm text-fg-muted">
          A Linux server with a public address (a VPS from any host).
          <template v-if="!doProvider">With a DigitalOcean account in Settings → Providers, its droplets can be picked here.</template>
        </p>
      </template>
      <p v-else class="text-sm text-fg-muted">
        A machine behind a router, such as a home server. Its apps are reached only through the tunnel, so it needs no public IP or open ports.
        Ubuntu or Windows.
      </p>

      <Field label="Name" :hint="kind === 'local' ? 'Shown everywhere in the dashboard, e.g. home-server.' : 'Shown everywhere in the dashboard, e.g. vps-1.'">
        <Input v-model="form.name" />
      </Field>
      <Field v-if="kind === 'local'" label="Location" hint="Optional. Where the machine is, e.g. home.">
        <Input v-model="form.location" />
      </Field>
      <Field v-else label="Public IP" hint="Optional. The agent reports it when it connects. Used to match DNS records to this server.">
        <Input v-model="form.publicIp" mono placeholder="203.0.113.10" />
      </Field>
      <p v-if="register.error.value" class="text-sm text-bad">{{ errorMessage(register.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="secondary" @click="open = false">Cancel</Button>
        <Button type="submit" :loading="register.isPending.value" :disabled="!form.name.trim()">Register</Button>
      </div>
    </form>
  </Modal>
</template>
