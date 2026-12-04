<script setup lang="ts">
// Settings → Deploy → Backups: the Spaces bucket database backups go to, and every backup (deleted clients too).
import {computed, reactive, ref} from 'vue'
import {useMutation, useQuery, useQueryClient} from '@tanstack/vue-query'
import {Lock} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import {ago} from '@/lib/format'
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
const form = reactive({region: '', bucket: '', prefix: 'vec-deploy-backups', accessKeyId: '', secretAccessKey: ''})
function startEdit() {
  const c = cfg.value
  Object.assign(form, {
    region: c?.region ?? '',
    bucket: c?.bucket ?? '',
    prefix: c?.prefix ?? 'vec-deploy-backups',
    accessKeyId: c?.accessKeyId ?? '',
    secretAccessKey: '',
  })
  editing.value = true
}
const save = useMutation({
  mutationFn: () =>
    trpc.deploySettings.setBackup.mutate({
      region: form.region.trim(),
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
</script>

<template>
  <Card
    title="Backups"
    description="Database backups go to a DigitalOcean Spaces bucket. The client's server streams pg_dump straight into it, so nothing lands on the server's disk; the key stays here and servers only get one-time upload links. Deleting a client always backs it up first."
  >
    <template v-if="q.data.value">
      <div v-if="configured && !editing" class="flex flex-wrap items-center gap-3 text-sm">
        <Badge tone="ok"><Lock class="size-3" />key saved</Badge>
        <span class="font-mono">{{ cfg!.bucket }}/{{ cfg!.prefix }}</span>
        <span class="text-fg-muted">{{ cfg!.region }}</span>
        <span class="text-xs text-fg-muted">updated {{ ago(cfg!.updatedAt) }}</span>
        <Button size="sm" variant="secondary" class="ml-auto" @click="startEdit">Change</Button>
      </div>
      <div v-else-if="!editing" class="flex items-center gap-3 text-sm">
        <Badge tone="warn">not set up</Badge>
        <span class="text-fg-muted">Clients can't be backed up or deleted until a bucket is set.</span>
        <Button size="sm" class="ml-auto" @click="startEdit">Set up</Button>
      </div>
      <form v-else class="grid max-w-xl grid-cols-2 gap-3" @submit.prevent="save.mutate()">
        <Field label="Region" hint="e.g. nyc3, fra1"><Input v-model="form.region" mono autocomplete="off" /></Field>
        <Field label="Bucket"><Input v-model="form.bucket" mono autocomplete="off" /></Field>
        <Field label="Folder in the bucket" class="col-span-2"><Input v-model="form.prefix" mono autocomplete="off" /></Field>
        <Field label="Access key" class="col-span-2" hint="A Spaces key with read and write access to this bucket. A bucket-limited key is best.">
          <Input v-model="form.accessKeyId" mono autocomplete="off" />
        </Field>
        <Field label="Secret key" class="col-span-2" :hint="cfg?.hasSecret ? 'Leave empty to keep the saved one.' : 'Checked by writing a test file, then stored encrypted.'">
          <Input v-model="form.secretAccessKey" type="password" mono autocomplete="new-password" />
        </Field>
        <div class="col-span-2 flex gap-2">
          <Button type="submit" :loading="save.isPending.value" :disabled="!form.region || !form.bucket || !form.accessKeyId || (!form.secretAccessKey && !cfg?.hasSecret)">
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
    description="Every client with a database (unless its Nightly backups switch is off) and every database backed up on a local server (unless that server's Nightly switch is off) is backed up once a day, one at a time per server. Nightly backups older than the kept days are deleted; other backups are only deleted by hand."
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
        <span class="text-fg-muted">Clients are only backed up before updates, restores, deletes and migrations, or by hand.</span>
      </template>
      <Button size="sm" variant="secondary" class="ml-auto" @click="editNightly">Change</Button>
    </div>
    <form v-else class="flex flex-wrap items-end gap-4 text-sm" @submit.prevent="saveNightly.mutate()">
      <label class="flex items-center gap-2 pb-2"><input v-model="nightly.enabled" type="checkbox" />Back up every night</label>
      <Field label="Starting at" :hint="zone">
        <select v-model.number="nightly.hourLocal" class="h-9 rounded-md border border-border bg-panel px-2 text-sm" :disabled="!nightly.enabled">
          <option v-for="h in 24" :key="h - 1" :value="h - 1">{{ hourLabel(h - 1) }}</option>
        </select>
      </Field>
      <Field label="Keep for (days)">
        <div class="w-24"><Input v-model.number="nightly.keepDays" type="number" min="1" max="365" :disabled="!nightly.enabled" /></div>
      </Field>
      <Field label="On local servers (days)" hint="dumps kept on the machine">
        <div class="w-24"><Input v-model.number="nightly.localKeepDays" type="number" min="1" max="365" /></div>
      </Field>
      <div class="flex gap-2 pb-0.5">
        <Button type="submit" :loading="saveNightly.isPending.value" :disabled="!(nightly.keepDays >= 1) || !(nightly.localKeepDays >= 1)">Save</Button>
        <Button type="button" variant="ghost" @click="nightlyEditing = false">Cancel</Button>
      </div>
      <p class="w-full text-xs text-fg-muted">
        Backups start within six hours of this time; a client that fails is tried again the next night. Lowering the days deletes older nightly backups straight away.
      </p>
      <p v-if="saveNightly.error.value" class="w-full text-sm text-bad">{{ errorMessage(saveNightly.error.value) }}</p>
    </form>
  </Card>

  <Card v-if="list.data.value?.length" title="All backups" description="Every client's successful backups, including clients that have been deleted. Restore from the client's own page." flush>
    <BackupList :backups="list.data.value" show-client />
  </Card>
</template>
