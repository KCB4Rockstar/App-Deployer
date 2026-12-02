<script setup lang="ts">
import {cva} from 'class-variance-authority'
import {Loader2} from 'lucide-vue-next'
import {cn} from '@/lib/utils'
import type {ClassValue} from 'clsx'

const button = cva(
  'inline-flex items-center justify-center gap-1.5 rounded-md text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent cursor-pointer whitespace-nowrap',
  {
    variants: {
      variant: {
        primary: 'bg-accent text-accent-fg hover:opacity-90',
        secondary: 'border border-border bg-panel hover:bg-muted',
        ghost: 'hover:bg-muted',
        danger: 'border border-bad/40 text-bad hover:bg-bad/10',
      },
      size: {sm: 'h-7 px-2.5 text-xs', md: 'h-9 px-3.5', icon: 'h-8 w-8'},
    },
    defaultVariants: {variant: 'primary', size: 'md'},
  },
)
// Spelled out (not VariantProps) because Vue's compiler can't resolve conditional types for runtime props.
type Props = {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'icon'
  loading?: boolean
  disabled?: boolean
  type?: 'button' | 'submit'
  class?: ClassValue
}
const props = withDefaults(defineProps<Props>(), {type: 'button'})
</script>

<template>
  <button :type="props.type" :class="cn(button({variant, size}), props.class)" :disabled="loading || disabled">
    <Loader2 v-if="loading" class="size-4 animate-spin" />
    <slot />
  </button>
</template>
