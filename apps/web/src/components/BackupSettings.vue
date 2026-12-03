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

  <Card v-if="list.data.value?.length" title="All backups" description="Every client's successful backups, including clients that have been deleted. Restore from the client's own page." flush>
    <BackupList :backups="list.data.value" show-client />
  </Card>
</template>
