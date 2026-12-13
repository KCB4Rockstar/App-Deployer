<script setup lang="ts">
// Several releases at once: pick the repos, fill in each one's release form, and the dashboard makes them one after
// another in the components' order (the backend first). Each waits for the one before to be tagged and its image
// built; if one fails, the rest aren't released.
import {computed, reactive, ref, watch} from 'vue'
import {useMutation} from '@tanstack/vue-query'
import {Tag} from 'lucide-vue-next'
import {trpc, errorMessage} from '@/lib/trpc'
import Modal from '@/components/ui/Modal.vue'
import Button from '@/components/ui/Button.vue'
import Badge from '@/components/ui/Badge.vue'
import Field from '@/components/ui/Field.vue'
import Input from '@/components/ui/Input.vue'

type Bump = 'major' | 'minor' | 'patch'
type Repo = Awaited<ReturnType<typeof trpc.releases.list.query>>['repos'][number]
type Releasable = Extract<Repo, {commits: unknown}>

const open = defineModel<boolean>('open', {required: true})
const props = defineProps<{repos: Repo[]; backendLatest: string | null}>()
const emit = defineEmits<{started: []}>()

const TITLE_MAX = 120
const CONFIRM = 'release'
const bumps: {key: Bump; label: string}[] = [
  {key: 'patch', label: 'Patch'},
  {key: 'minor', label: 'Minor'},
  {key: 'major', label: 'Major'},
]
function next(v: string, bump: Bump) {
  const [a, b, c] = v.split('.').map(Number) as [number, number, number]
  return bump === 'major' ? `${a + 1}.0.0` : bump === 'minor' ? `${a}.${b + 1}.0` : `${a}.${b}.${c + 1}`
}

/** Repos with something to release that the token can write to: the same rule as each repo's Release… button. */
const releasable = computed(() =>
  props.repos.filter(
    (r): r is Releasable => 'commits' in r && !!r.branch && !r.error && !(r.latest && !r.ahead) && r.canPush !== false && !!r.base && !!r.commits.length,
  ),
)

const step = ref<'pick' | 'forms'>('pick')
const picked = reactive<Record<string, boolean>>({})
type Form = {bump: Bump; title: string; notes: string; requires: string; requiresTouched: boolean}
const forms = reactive<Record<string, Form>>({})
const confirm = ref('')

watch(open, (v) => {
  if (!v) return
  step.value = 'pick'
  confirm.value = ''
  for (const k of Object.keys(picked)) delete picked[k]
  for (const r of releasable.value) picked[r.key] = false
  start.reset()
})

const chosen = computed(() => releasable.value.filter((r) => picked[r.key]))
const versionOf = (r: Releasable) => next(r.base!, forms[r.key]?.bump ?? 'patch')
/** The backend's new version when it's released alongside: the front ends need it by default. */
const newBackend = computed(() => {
  const b = chosen.value.find((r) => r.key === 'backend')
  return b && forms[b.key] ? versionOf(b) : null
})

function toForms() {
  for (const r of chosen.value) {
    if (forms[r.key]) continue
    // The latest commit's first line names the release; one past the limit is shortened at a word and kept whole in the notes.
    const subject = (r.commits[0]?.message ?? '').split('\n')[0]!.trim()
    const long = subject.length > TITLE_MAX
    forms[r.key] = {
      bump: r.suggest?.bump ?? 'patch',
      title: long ? subject.slice(0, TITLE_MAX - 1).replace(/\s+\S*$/, '') + '…' : subject,
      notes: long ? subject : '',
      requires: '',
      requiresTouched: false,
    }
  }
  step.value = 'forms'
}
// A front end's "needs backend" follows the backend being released with it, until it's typed over.
watch(
  [newBackend, () => step.value],
  () => {
    for (const r of chosen.value) {
      const f = forms[r.key]
      if (f && r.kind === 'spa' && !f.requiresTouched) f.requires = newBackend.value ?? props.backendLatest ?? ''
    }
  },
  {immediate: true},
)

const titleOk = (f: Form) => f.title.trim().length >= 3 && f.title.trim().length <= TITLE_MAX
const ready = computed(() => chosen.value.length > 0 && chosen.value.every((r) => forms[r.key] && titleOk(forms[r.key]!)) && confirm.value.trim() === CONFIRM)

const start = useMutation({
  mutationFn: () =>
    trpc.releases.releaseMany.mutate({
      items: chosen.value.map((r) => {
        const f = forms[r.key]!
        const req = f.requires.trim()
        return {
          component: r.key,
          bump: f.bump,
          version: versionOf(r),
          head: r.commits[0]!.sha,
          title: f.title.trim(),
          notes: f.notes,
          requiresBackend: r.kind === 'spa' && /^\d+\.\d+\.\d+$/.test(req) ? req : null,
        }
      }),
    }),
  onSuccess: () => {
    open.value = false
    emit('started')
  },
})
</script>

<template>
  <Modal v-model:open="open" title="Release several" wide>
    <template v-if="step === 'pick'">
      <p class="mb-3 text-sm text-fg-muted">
        Pick what to release. They're made one after another, the backend first. Each waits until the one before is tagged and its image has built, and if one fails the rest aren't released.
      </p>
      <p v-if="!releasable.length" class="text-sm text-fg-muted">Nothing has new commits to release right now.</p>
      <ul v-else class="divide-y divide-border rounded-md border border-border">
        <li v-for="r in releasable" :key="r.key">
          <label class="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm">
            <input v-model="picked[r.key]" type="checkbox" class="size-4" />
            <span class="font-medium">{{ r.name }}</span>
            <span class="text-xs text-fg-muted">{{ r.ahead }} commit{{ r.ahead === 1 ? '' : 's' }} since v{{ r.latest }}</span>
            <span v-if="r.suggest" class="ml-auto text-xs text-fg-muted">suggests {{ r.suggest.bump }}</span>
          </label>
        </li>
      </ul>
      <div class="mt-4 flex justify-end gap-2">
        <Button variant="ghost" @click="open = false">Cancel</Button>
        <Button :disabled="!chosen.length" @click="toForms">Next ({{ chosen.length }})</Button>
      </div>
    </template>

    <form v-else class="space-y-5" @submit.prevent="ready && start.mutate()">
      <section v-for="(r, i) in chosen" :key="r.key" class="space-y-3 rounded-md border border-border p-3">
        <header class="flex flex-wrap items-center gap-2">
          <span class="text-xs text-fg-muted">{{ i + 1 }}.</span>
          <span class="font-medium">{{ r.name }}</span>
          <Badge tone="neutral"><Tag class="size-3" />v{{ r.latest }} → v{{ versionOf(r) }}</Badge>
          <span class="font-mono text-xs text-fg-muted">{{ r.repo }} · {{ r.branch }}</span>
        </header>
        <div class="flex flex-wrap gap-2">
          <label
            v-for="b in bumps"
            :key="b.key"
            :class="['cursor-pointer rounded-md border px-2.5 py-1.5 text-xs', forms[r.key]!.bump === b.key ? 'border-accent bg-accent/5' : 'border-border hover:bg-muted']"
          >
            <input v-model="forms[r.key]!.bump" type="radio" :value="b.key" class="sr-only" />
            <span class="font-medium">{{ b.label }}</span> <span class="font-mono">{{ next(r.base!, b.key) }}</span>
            <span v-if="r.suggest?.bump === b.key" class="ml-1 text-fg-muted">suggested</span>
          </label>
        </div>
        <p v-if="r.suggest" class="text-xs text-fg-muted">{{ r.suggest.why }}</p>
        <Field label="Title">
          <Input v-model="forms[r.key]!.title" />
          <p class="mt-1 text-right text-xs" :class="forms[r.key]!.title.trim().length > TITLE_MAX ? 'text-bad' : 'text-fg-muted'">{{ forms[r.key]!.title.trim().length }} / {{ TITLE_MAX }}</p>
        </Field>
        <Field label="Notes" hint="Optional. Markdown. The commits since the last release are listed under it.">
          <textarea v-model="forms[r.key]!.notes" rows="2" class="w-full rounded-md border border-border bg-panel px-3 py-2 text-sm outline-none focus:border-fg-muted" />
        </Field>
        <Field
          v-if="r.kind === 'spa'"
          label="Needs vec-core-backend"
          :hint="newBackend ? `Set to the backend released with it (${newBackend}). Leave empty if any will do.` : 'The oldest backend this front end works with. Leave empty if any will do.'"
        >
          <Input :model-value="forms[r.key]!.requires" mono placeholder="0.9.2" @update:model-value="(v) => ((forms[r.key]!.requires = String(v ?? '')), (forms[r.key]!.requiresTouched = true))" />
        </Field>
      </section>
      <p class="text-xs text-fg-muted">
        Each is released the same way as on its own (a tag, plus a version commit where the repo's workflow still checks package.json), only if nothing else
        landed on its branch meanwhile. A tag can't be taken back once its image is published.
      </p>
      <Field :label="`Type ${CONFIRM} to confirm`">
        <Input v-model="confirm" mono autocomplete="off" />
      </Field>
      <p v-if="start.error.value" class="text-sm text-bad">{{ errorMessage(start.error.value) }}</p>
      <div class="flex justify-end gap-2">
        <Button variant="ghost" @click="step = 'pick'">Back</Button>
        <Button type="submit" :disabled="!ready" :loading="start.isPending.value">Release {{ chosen.length }}</Button>
      </div>
    </form>
  </Modal>
</template>
