<script setup lang="ts">
import {DialogRoot, DialogPortal, DialogOverlay, DialogContent, DialogTitle, DialogDescription, DialogClose} from 'reka-ui'
import {X} from 'lucide-vue-next'

const open = defineModel<boolean>('open', {required: true})
/** `wide` for forms with more in them; `xwide` for a table. */
defineProps<{title: string; description?: string; wide?: boolean; xwide?: boolean}>()
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-40 bg-black/40" />
      <DialogContent
        :class="[
          'fixed top-[12vh] left-1/2 z-50 max-h-[76vh] w-[calc(100vw-2rem)] -translate-x-1/2 overflow-y-auto rounded-lg border border-border bg-panel p-5 shadow-xl',
          xwide ? 'max-w-5xl' : wide ? 'max-w-2xl' : 'max-w-md',
        ]"
      >
        <div class="mb-4 flex items-start justify-between gap-4">
          <div>
            <DialogTitle class="text-base font-semibold">{{ title }}</DialogTitle>
            <DialogDescription v-if="description" class="mt-1 text-sm text-fg-muted">{{ description }}</DialogDescription>
          </div>
          <DialogClose class="rounded p-1 text-fg-muted hover:bg-muted" aria-label="Close"><X class="size-4" /></DialogClose>
        </div>
        <slot />
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
