<script setup lang="ts">
// A setting's value field: hidden while typed when the value is a secret.
import Input from '@/components/ui/Input.vue'

const value = defineModel<string>({required: true})
defineProps<{secret: boolean}>()
</script>

<template>
  <Input v-model="value" :type="secret ? 'password' : 'text'" autocomplete="new-password" mono />
</template>
