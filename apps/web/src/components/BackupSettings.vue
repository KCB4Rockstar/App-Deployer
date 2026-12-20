<script setup lang="ts">
// Settings → Deploy → Backups: the bucket (Cloudflare R2, DigitalOcean Spaces or other S3) database backups go to, and every backup (deleted clients too).
import {computed, reactive, ref, watch} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Lock} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago, bytes} from '@/lib/format'
import {backupTrigger} from '@/lib/backups'
import Card from '@/components/ui/Card.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Input from '@/components/ui/Input.vue'
import Field from '@/components/ui/Field.vue'
import BackupList from '@/components/BackupList.vue'

const qc = useQueryClient()
const q = useQuery({queryKey: ['deploySettings.get'], queryFn: () => trpc.deploySettings.get.query()})
const list = useQuery({queryKey: ['backups.list', 'all'], queryFn: () => trpc.backups.list.query({})})
const cfg = computed(() => q.data.value?.backup ?? null)

const editing = ref(false)
const PROVIDERS = [
  {v: 'r2', l: 'Cloudflare R2'},
  {v: 'spaces', l: 'DigitalOcean Spaces'},
  {v: 's3', l: 'Other S3'},
] as const
type BucketProvider = (typeof PROVIDERS)[number]['v']
const providerLabel = (p: string | null | undefined) => PROVIDERS.find((x) => x.v === p)?.l ?? 'S3'
const form = reactive({provider: 'r2' as BucketProvider, region: '', accountId: '', endpoint: '', bucket: '', prefix: 'app-deployer-backups', accessKeyId: '', secretAccessKey: ''})
function startEdit() {
  const c = cfg.value
  Object.assign(form, {
    provider: (c?.provider as BucketProvider | null) ?? 'r2',
    region: c?.provider === 'r2' ? '' : (c?.region ?? ''),
    accountId: c?.accountId || c?.cloudflareAccountId || '',
    endpoint: c?.endpoint ?? '',
    bucket: c?.bucket ?? '',
    prefix: c?.prefix ?? 'app-deployer-backups',
    accessKeyId: c?.accessKeyId ?? '',
    secretAccessKey: '',
  })
  editing.value = true
}
const save = useMutation({
  mutationFn: () =>
    trpc.deploySettings.setBackup.mutate({
      provider: form.provider,
      region: form.region.trim(),
      accountId: form.accountId.trim(),
      endpoint: form.endpoint.trim(),
      bucket: form.bucket.trim(),
      prefix: form.prefix.trim().replace(/^\/+|\/+$/g, ''),
      accessKeyId: form.accessKeyId.trim(),
      secretAccessKey: form.secretAccessKey.trim(),
    }),
  onSuccess: () => {
    editing.value = false
    form.secretAccessKey = ''
    qc.invalidateQueries({queryKey: ['deploySettings.get']})
  },
})
const whereSet = computed(() =>
  form.provider === 'r2' ? !!form.accountId.trim() : form.provider === 'spaces' ? !!form.region.trim() : true,
)
const savedWhere = computed(() => {
  const c = cfg.value
  const at = c?.provider === 'spaces' ? c.region : c?.provider === 's3' ? c.endpoint : null
  return providerLabel(c?.provider) + (at ? ` · ${at}` : '')
})
const configured = computed(() => !!cfg.value?.hasSecret && !!cfg.value.bucket)

// ---- nightly: the hour is stored in UTC and shown in this browser's time
const toLocal = (hUtc: number) => new Date(Date.UTC(2000, 0, 1, hUtc)).getHours()
const toUtc = (hLocal: number) => new Date(2000, 0, 1, hLocal).getUTCHours()
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})
// Shown as "your time, UTC−4" rather than the zone's name: Windows often reports names like "Etc/GMT+4", whose
// sign is the reverse of the offset.
const zone = (() => {
  const off = -new Date().getTimezoneOffset() / 60
  return `your time, UTC${off === 0 ? '' : off > 0 ? `+${off}` : `−${-off}`}`
})()
const nightly = reactive({enabled: false, hourLocal: 2, keepDays: 14, localKeepDays: 7})
const nightlyEditing = ref(false)
function editNightly() {
  const n = cfg.value!.nightly
  Object.assign(nightly, {enabled: n.enabled || !configured.value ? n.enabled : true, hourLocal: toLocal(n.hourUtc), keepDays: n.keepDays, localKeepDays: n.localKeepDays})
  saveNightly.reset()
  nightlyEditing.value = true
}
const saveNightly = useMutation({
  mutationFn: () => trpc.deploySettings.setNightly.mutate({
      enabled: nightly.enabled,
      hourUtc: toUtc(nightly.hourLocal),
      keepDays: nightly.keepDays,
      localKeepDays: nightly.localKeepDays,
    }),
  onSuccess: () => {
    nightlyEditing.value = false
    qc.invalidateQueries({queryKey: ['deploySettings.get']})
    qc.invalidateQueries({queryKey: ['backups.list']})
  },
})

// ---- automatic backups (before updates, moves, restores...): the newest few per client are kept
const autoEditing = ref(false)
const autoKeepForm = ref(5)
const autoKeepChecked = ref(5)
let autoTimer: ReturnType<typeof setTimeout> | undefined
watch(autoKeepForm, (v) => {
  clearTimeout(autoTimer)
  autoTimer = setTimeout(() => (autoKeepChecked.value = v), 300)
})
const autoValid = computed(() => Number.isInteger(autoKeepForm.value) && autoKeepForm.value >= 1 && autoKeepForm.value <= 100)
const autoPreview = useQuery({
  queryKey: computed(() => ['deploySettings.autoKeepPreview', autoKeepChecked.value]),
  queryFn: () => trpc.deploySettings.autoKeepPreview.query({keep: autoKeepChecked.value}),
  enabled: computed(() => autoEditing.value && Number.isInteger(autoKeepChecked.value) && autoKeepChecked.value >= 1 && autoKeepChecked.value <= 100),
})
const autoReasons = computed(() => (cfg.value?.autoReasons ?? []).map((r) => backupTrigger(r).toLowerCase()).join(', '))
function editAuto() {
  autoKeepForm.value = autoKeepChecked.value = cfg.value!.autoKeep ?? cfg.value!.autoKeepDefault
  saveAuto.reset()
  autoEditing.value = true
}
const saveAuto = useMutation({
  mutationFn: () => trpc.deploySettings.setAutoKeep.mutate({keep: autoKeepForm.value}),
  onSuccess: () => {
    autoEditing.value = false
    qc.invalidateQueries({queryKey: ['deploySettings.get']})
    qc.invalidateQueries({queryKey: ['backups.list']})
  },
})
</script>

<template>
  <Card
    title="Backups"
    description="Database backups go to an S3 bucket: Cloudflare R2, DigitalOcean Spaces or any other S3-compatible store. The deployment's server streams pg_dump straight into it, so nothing lands on the server's disk; the key stays here and servers only get one-time upload links. Deleting a deployment always backs it up first."
  >
    <template v-if="q.data.value">
      <div v-if="configured && !editing" class="flex flex-wrap items-center gap-3 text-sm">
        <Badge tone="ok"><Lock class="size-3" />key saved</Badge>
        <span class="font-mono">{{ cfg!.bucket }}/{{ cfg!.prefix }}</span>
        <span class="text-fg-muted">{{ savedWhere }}</span>
        <span class="text-xs text-fg-muted">updated {{ ago(cfg!.updatedAt) }}</span>
        <Button size="sm" variant="secondary" class="ml-auto" @click="startEdit">Change</Button>
      </div>
      <div v-else-if="!editing" class="flex items-center gap-3 text-sm">
        <Badge tone="warn">not set up</Badge>
        <span class="text-fg-muted">Deployments can't be backed up or deleted until a bucket is set.</span>
        <Button size="sm" class="ml-auto" @click="startEdit">Set up</Button>
      </div>
      <form v-else class="grid max-w-xl grid-cols-2 gap-3" @submit.prevent="save.mutate()">
        <div class="col-span-2 flex gap-1">
          <button
            v-for="p in PROVIDERS"
            :key="p.v"
            type="button"
            :class="['rounded-md px-3 py-1 text-sm', form.provider === p.v ? 'bg-muted font-medium' : 'text-fg-muted hover:text-fg']"
            @click="form.provider = p.v"
          >
            {{ p.l }}
          </button>
        </div>
        <Field
          v-if="form.provider === 'r2'"
          label="Cloudflare account id"
          :hint="cfg?.cloudflareAccountId && form.accountId === cfg.cloudflareAccountId ? 'The account your tunnels use.' : 'On the R2 page in Cloudflare’s dashboard.'"
        >
          <Input v-model="form.accountId" mono autocomplete="off" />
        </Field>
        <Field v-else-if="form.provider === 'spaces'" label="Region" hint="e.g. nyc3, fra1"><Input v-model="form.region" mono autocomplete="off" /></Field>
        <div v-else class="col-span-2 grid grid-cols-2 gap-3">
          <Field label="Endpoint" class="col-span-2" hint="The address of its S3 API, starting with https. Empty for AWS itself."><Input v-model="form.endpoint" mono autocomplete="off" /></Field>
          <Field label="Region" hint="e.g. us-east-1"><Input v-model="form.region" mono autocomplete="off" /></Field>
        </div>
        <Field label="Bucket"><Input v-model="form.bucket" mono autocomplete="off" /></Field>
        <Field label="Folder in the bucket" class="col-span-2"><Input v-model="form.prefix" mono autocomplete="off" /></Field>
        <Field label="Access key" class="col-span-2" :hint="form.provider === 'r2' ? 'An R2 API token’s Access Key ID, with Object Read & Write on this bucket only.' : 'A key with read and write access to this bucket. A bucket-limited key is best.'">
          <Input v-model="form.accessKeyId" mono autocomplete="off" />
        </Field>
        <Field label="Secret key" class="col-span-2" :hint="cfg?.hasSecret ? 'Leave empty to keep the saved one.' : 'Checked by writing a test file, then stored encrypted.'">
          <Input v-model="form.secretAccessKey" type="password" mono autocomplete="new-password" />
        </Field>
        <div class="col-span-2 flex gap-2">
          <Button type="submit" :loading="save.isPending.value" :disabled="!whereSet || !form.bucket || !form.accessKeyId || (!form.secretAccessKey && !cfg?.hasSecret)">
            Check and save
          </Button>
          <Button type="button" variant="ghost" @click="editing = false">Cancel</Button>
        </div>
        <p v-if="save.error.value" class="col-span-2 text-sm text-bad">{{ errorMessage(save.error.value) }}</p>
      </form>
    </template>
  </Card>

  <Card
    v-if="q.data.value && configured"
    title="Nightly backups"
    description="Every deployment with a database (unless its Nightly backups switch is off) and every database on a local server (unless that server's Nightly switch is off) is backed up once a day, one at a time per server. Nightly backups older than the kept days are deleted."
  >
    <div v-if="!nightlyEditing" class="flex flex-wrap items-center gap-3 text-sm">
      <template v-if="cfg!.nightly.enabled">
        <Badge tone="ok">on</Badge>
        <span>From {{ hourLabel(toLocal(cfg!.nightly.hourUtc)) }} <span class="text-fg-muted">({{ zone }})</span>, kept {{ cfg!.nightly.keepDays }} days</span>
        <span class="text-xs text-fg-muted">local servers keep {{ cfg!.nightly.localKeepDays }} days on the machine</span>
        <span v-if="cfg!.nightly.next" class="text-xs text-fg-muted">next {{ new Date(cfg!.nightly.next).toLocaleString() }}</span>
      </template>
      <template v-else>
        <Badge tone="warn">off</Badge>
        <span class="text-fg-muted">Deployments are only backed up before updates, restores, deletes and migrations, or by hand.</span>
      </template>
      <Button size="sm" variant="secondary" class="ml-auto" @click="editNightly">Change</Button>
    </div>
    <form v-else class="max-w-2xl space-y-4 text-sm" @submit.prevent="saveNightly.mutate()">
      <label class="flex items-center gap-2 font-medium"><input v-model="nightly.enabled" type="checkbox" />Back up every night</label>
      <div class="grid gap-4 sm:grid-cols-3">
        <Field label="Starts at" :hint="zone">
          <select v-model.number="nightly.hourLocal" class="h-9 w-full rounded-md border border-border bg-panel px-2 text-sm" :disabled="!nightly.enabled">
            <option v-for="h in 24" :key="h - 1" :value="h - 1">{{ hourLabel(h - 1) }}</option>
          </select>
        </Field>
        <Field label="Keep nightly backups" hint="days, in the bucket">
          <Input v-model.number="nightly.keepDays" type="number" min="1" max="365" :disabled="!nightly.enabled" />
        </Field>
        <Field label="Keep dumps on local servers" hint="days, on the machine">
          <Input v-model.number="nightly.localKeepDays" type="number" min="1" max="365" />
        </Field>
      </div>
      <p class="text-xs text-fg-muted">
        Backups start within six hours of this time; a deployment that fails is tried again the next night. Lowering the days deletes older nightly backups straight away.
      </p>
      <p v-if="saveNightly.error.value" class="text-sm text-bad">{{ errorMessage(saveNightly.error.value) }}</p>
      <div class="flex gap-2">
        <Button type="submit" :loading="saveNightly.isPending.value" :disabled="!(nightly.keepDays >= 1) || !(nightly.localKeepDays >= 1)">Save</Button>
        <Button type="button" variant="ghost" @click="nightlyEditing = false">Cancel</Button>
      </div>
    </form>
  </Card>

  <Card
    v-if="q.data.value && configured"
    title="Automatic backups"
    :description="`The backups the dashboard makes on its own (${autoReasons}). Each deployment keeps its newest ones, all of these counted together; older ones are deleted. Nightly backups don't count towards this (they keep their own days), manual backups are only deleted by hand, and the copies taken for a migration's staging go when staging ends.`"
  >
    <div v-if="!autoEditing" class="flex flex-wrap items-center gap-3 text-sm">
      <template v-if="cfg!.autoKeep">
        <Badge tone="ok">on</Badge>
        <span>Each deployment keeps its newest <strong>{{ cfg!.autoKeep }}</strong></span>
      </template>
      <template v-else>
        <Badge tone="warn">no limit yet</Badge>
        <span class="text-fg-muted">All automatic backups are kept until a limit is saved here; you'll see what it deletes first.</span>
      </template>
      <Button size="sm" :variant="cfg!.autoKeep ? 'secondary' : undefined" class="ml-auto" @click="editAuto">{{ cfg!.autoKeep ? 'Change' : 'Set a limit' }}</Button>
    </div>
    <form v-else class="max-w-2xl space-y-4 text-sm" @submit.prevent="saveAuto.mutate()">
      <div class="grid gap-4 sm:grid-cols-3">
        <Field label="Keep per deployment" hint="newest automatic backups">
          <Input v-model.number="autoKeepForm" type="number" min="1" max="100" />
        </Field>
      </div>
      <template v-if="autoValid">
        <p v-if="autoPreview.isFetching.value && !autoPreview.data.value" class="text-xs text-fg-muted">Checking what this would delete…</p>
        <p v-else-if="autoPreview.data.value?.count" class="rounded-md border border-bad/40 bg-bad/8 p-2 text-sm">
          Saving deletes <strong>{{ autoPreview.data.value.count }}</strong> older automatic backup{{ autoPreview.data.value.count === 1 ? '' : 's' }}
          ({{ bytes(autoPreview.data.value.bytes) }}) from the bucket for good, of {{ autoPreview.data.value.clients.join(', ') }}.
        </p>
        <p v-else-if="autoPreview.data.value" class="text-xs text-fg-muted">No deployment has more than this now, so nothing is deleted.</p>
      </template>
      <p v-else class="text-xs text-bad">Between 1 and 100.</p>
      <p v-if="saveAuto.error.value" class="text-sm text-bad">{{ errorMessage(saveAuto.error.value) }}</p>
      <div class="flex gap-2">
        <Button type="submit" :variant="autoPreview.data.value?.count ? 'danger' : undefined" :loading="saveAuto.isPending.value" :disabled="!autoValid">
          {{ autoPreview.data.value?.count ? `Save and delete ${autoPreview.data.value.count}` : 'Save' }}
        </Button>
        <Button type="button" variant="ghost" @click="autoEditing = false">Cancel</Button>
      </div>
    </form>
  </Card>

  <Card v-if="list.data.value?.length" title="All backups" description="Every deployment's successful backups, including deleted ones. Restore from the deployment's own page." flush>
    <BackupList :backups="list.data.value" show-client />
  </Card>
</template>
