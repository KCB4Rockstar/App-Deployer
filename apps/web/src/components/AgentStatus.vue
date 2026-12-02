<script setup lang="ts">
import Badge from '@/components/ui/Badge.vue'
defineProps<{status: 'never_connected' | 'online' | 'offline'}>()
</script>

<template>
  <Badge v-if="status === 'online'" tone="ok"><span class="size-1.5 rounded-full bg-ok" />online</Badge>
  <Badge v-else-if="status === 'offline'" tone="bad"><span class="size-1.5 rounded-full bg-bad" />offline</Badge>
  <Badge v-else tone="neutral">not installed</Badge>
</template>
