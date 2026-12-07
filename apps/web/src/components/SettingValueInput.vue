<script setup lang="ts">
// A setting's value field. The region settings (time zone, locale, currency) are picked from a searchable list of
// valid values instead of typed; anything else is a plain input.
import {computed, nextTick, ref, watch} from 'vue'
import {Search} from 'lucide-vue-next'
import Input from '@/components/ui/Input.vue'
import Modal from '@/components/ui/Modal.vue'
import {isRegionKey, localeOption, regionOptions, REGION_DEFAULTS, validLocale, type RegionKey} from '@/lib/region'

const value = defineModel<string>({required: true})
const props = defineProps<{settingKey: string; secret: boolean}>()

const regionKey = computed(() => (isRegionKey(props.settingKey) ? (props.settingKey.trim() as RegionKey) : null))
const TITLES: Record<RegionKey, string> = {VEC_TIMEZONE: 'Time zone', VEC_LOCALE: 'Date and number format', VEC_CURRENCY: 'Currency'}

const open = ref(false)
const query = ref('')
const searchEl = ref<HTMLElement | null>(null)
const options = computed(() => (regionKey.value ? regionOptions(regionKey.value) : []))
const shown = computed(() => {
  const words = query.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const all = options.value.filter((o) => words.every((w) => o.search.includes(w)))
  // A locale that isn't listed can still be used if it's valid.
  const q = query.value.trim()
  if (regionKey.value === 'VEC_LOCALE' && q && !all.some((o) => o.value.toLowerCase() === q.toLowerCase()) && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i.test(q) && validLocale(q))
    all.unshift(localeOption(Intl.getCanonicalLocales(q)[0]!))
  return all.slice(0, 300)
})
const current = computed(() => options.value.find((o) => o.value === value.value) ?? (value.value && regionKey.value === 'VEC_LOCALE' && validLocale(value.value) ? localeOption(value.value) : null))

watch(open, async (o) => {
  if (!o) return
  query.value = ''
  await nextTick()
  searchEl.value?.querySelector('input')?.focus()
})
function pick(v: string) {
  value.value = v
  open.value = false
}
</script>

<template>
  <Input v-if="!regionKey" v-model="value" :type="secret ? 'password' : 'text'" autocomplete="new-password" mono />
  <template v-else>
    <button
      type="button"
      class="flex h-9 w-full items-center gap-2 rounded-md border border-border bg-panel px-3 text-left text-sm hover:border-fg-muted"
      @click="open = true"
    >
      <span v-if="current" class="min-w-0 truncate"><span class="font-mono">{{ current.value }}</span> <span class="text-fg-muted">{{ current.detail }}</span></span>
      <span v-else-if="value" class="truncate font-mono text-bad">{{ value }} (not valid)</span>
      <span v-else class="text-fg-muted">Choose… (the backend uses {{ REGION_DEFAULTS[regionKey] }} when unset)</span>
      <Search class="ml-auto size-4 shrink-0 text-fg-muted" />
    </button>
    <Modal v-model:open="open" :title="TITLES[regionKey]" :description="`For ${regionKey}. Search, then pick one.`" wide>
      <div ref="searchEl">
        <Input v-model="query" :placeholder="regionKey === 'VEC_TIMEZONE' ? 'Guyana, Port of Spain, London, UTC−04…' : regionKey === 'VEC_CURRENCY' ? 'GYD, Trinidad, dollar…' : 'en-GY, English, Spanish…'" />
      </div>
      <ul class="mt-3 max-h-[50vh] divide-y divide-border overflow-y-auto rounded-md border border-border">
        <li v-for="o in shown" :key="o.value">
          <button
            type="button"
            class="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-muted"
            :class="o.value === value && 'bg-muted font-medium'"
            @click="pick(o.value)"
          >
            <span class="min-w-0 flex-1 truncate">{{ o.label }}</span>
            <span class="shrink-0 text-xs text-fg-muted">{{ o.detail }}</span>
          </button>
        </li>
        <li v-if="!shown.length" class="px-3 py-3 text-sm text-fg-muted">Nothing matches.</li>
      </ul>
    </Modal>
  </template>
</template>
