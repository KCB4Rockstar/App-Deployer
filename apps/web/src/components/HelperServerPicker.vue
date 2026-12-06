<script setup lang="ts">
// Picks the cloud server that runs pg_dump / pg_restore against a cluster (a backup of a database no client uses, or
// a database move for a client on a local machine). Nothing is picked for the person; a server that can't do it right
// now is shown greyed out with why.
defineProps<{servers: {id: string; name: string; blocked: string | null}[] | undefined; loading?: boolean; label: string}>()
const picked = defineModel<string>({required: true})
</script>

<template>
  <fieldset class="mb-3">
    <legend class="mb-1.5 text-sm font-medium">{{ label }}</legend>
    <p v-if="loading" class="text-sm text-fg-muted">Checking the cloud servers…</p>
    <p v-else-if="!servers?.length" class="text-sm text-warn">There are no cloud servers on the dashboard.</p>
    <ul v-else class="space-y-1.5">
      <li v-for="s in servers" :key="s.id">
        <label
          :class="['flex items-start gap-2 rounded-md border p-2 text-sm', s.blocked ? 'border-border opacity-60' : 'cursor-pointer border-border hover:bg-muted', picked === s.id && 'border-fg']"
        >
          <input v-model="picked" type="radio" :value="s.id" :disabled="!!s.blocked" class="mt-1" />
          <span>
            <span class="font-medium">{{ s.name }}</span>
            <span v-if="s.blocked" class="block text-xs text-warn">{{ s.blocked }}</span>
          </span>
        </label>
      </li>
    </ul>
  </fieldset>
</template>
