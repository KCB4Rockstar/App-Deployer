<script setup lang="ts">
// How a migration's staging is made: a full copy of the live database, a light one without the rows of some big
// tables, or none at all.
import {bytes} from '@/lib/format'

type Table = {name: string; bytes: number; rows: number; referenced: boolean}
defineProps<{
  local: boolean
  lightReady: boolean
  tables: Table[] | undefined
  tablesLoading: boolean
  tablesError: string | null
  leftOut: number
  total: number
}>()
const mode = defineModel<'full' | 'light' | 'skip'>('mode', {required: true})
const picked = defineModel<string[]>('picked', {required: true})

function toggle(name: string) {
  picked.value = picked.value.includes(name) ? picked.value.filter((t) => t !== name) : [...picked.value, name]
}
const OPTIONS = [
  {key: 'full', label: 'Full copy', note: 'Everything, so staging is an exact copy to test against. Takes longest on a big database.'},
  {key: 'light', label: 'Light copy', note: "All tables, but the rows of the big ones you pick are left out (they're copied empty). Much quicker; screens that use them look empty on staging."},
  {key: 'skip', label: 'Skip staging', note: 'Nothing is copied or tested. The switch-over deploys straight onto the live addresses after backing up the database; switching back stays possible.'},
] as const
</script>

<template>
  <fieldset class="max-w-2xl space-y-1.5">
    <legend class="mb-1 text-xs text-fg-muted">Staging database</legend>
    <label v-for="o in OPTIONS" :key="o.key" class="flex cursor-pointer gap-2 rounded-md border p-2" :class="mode === o.key ? 'border-fg-muted' : 'border-border'">
      <input v-model="mode" type="radio" :value="o.key" class="mt-0.5" />
      <span>
        <span class="font-medium">{{ o.label }}</span>
        <span class="block text-xs text-fg-muted">{{ o.note }}</span>
      </span>
    </label>

    <div v-if="mode === 'light'" class="rounded-md border border-border p-2 text-xs">
      <p v-if="!lightReady" class="text-warn">Light copies need agent 0.18.0 or later on the server staging runs on. Update it on the server's page.</p>
      <p v-else-if="tablesLoading" class="text-fg-muted">Reading the biggest tables…</p>
      <p v-else-if="tablesError" class="text-bad">{{ tablesError }}</p>
      <template v-else-if="tables">
        <p class="mb-1 text-fg-muted">
          Pick the tables whose rows to leave out. Tables other tables point at can't be (the copy's links between rows would break).
          <template v-if="picked.length"> Leaves out about {{ bytes(leftOut) }} of the {{ bytes(total) }} listed.</template>
        </p>
        <div class="overflow-x-auto">
          <table class="w-full">
            <tbody>
              <tr v-for="t in tables" :key="t.name" class="border-t border-border" :class="t.referenced ? 'text-fg-muted' : ''">
                <td class="w-6 py-1">
                  <input type="checkbox" :checked="picked.includes(t.name)" :disabled="t.referenced" @change="toggle(t.name)" />
                </td>
                <td class="py-1 font-mono">{{ t.name }}</td>
                <td class="py-1 text-right tabular-nums">{{ bytes(t.bytes) }}</td>
                <td class="py-1 pl-3 text-right tabular-nums">{{ t.rows.toLocaleString() }} rows</td>
                <td class="py-1 pl-3">{{ t.referenced ? 'other tables point at it' : '' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>
    <p v-if="mode === 'full' && local" class="text-xs text-fg-muted">
      With agent 0.18.0 the copy works on several tables at once, which is usually a few times quicker than before.
    </p>
  </fieldset>
</template>
