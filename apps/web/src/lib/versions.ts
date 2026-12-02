// Published release versions for several components at once (one GHCR lookup each, newest first).
import {computed, type MaybeRefOrGetter, toValue} from 'vue'
import {useQuery} from '@tanstack/vue-query'
import {trpc} from '@/lib/trpc'

export type ComponentVersions = Record<string, {versions: string[]; error: string | null}>

export function useComponentVersions(keys: MaybeRefOrGetter<string[]>, enabled: MaybeRefOrGetter<boolean> = true) {
  const sorted = computed(() => [...new Set(toValue(keys))].sort())
  return useQuery({
    queryKey: computed(() => ['deploySettings.versions', ...sorted.value]),
    queryFn: async (): Promise<ComponentVersions> => {
      const results = await Promise.all(
        sorted.value.map(async (key) => {
          // GHCR problems come back as `error` in the result. A thrown error means the dashboard itself couldn't be
          // reached, so it's left to fail the query and be retried rather than shown as "no versions".
          const r = await trpc.deploySettings.versions.query({component: key})
          return [key, {versions: r.versions, error: r.error ?? null}] as const
        }),
      )
      return Object.fromEntries(results)
    },
    enabled: computed(() => toValue(enabled) && sorted.value.length > 0),
    staleTime: 60_000,
  })
}
