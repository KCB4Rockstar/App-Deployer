// The search box on the list pages: every word typed has to appear somewhere in a row's fields, in any order and case.
import {computed} from 'vue'
import {useRoute, useRouter} from 'vue-router'

export function matches(query: string, ...fields: (string | null | undefined)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const hay = fields.filter(Boolean).join(' ').toLowerCase()
  return words.every((w) => hay.includes(w))
}

/** The search kept in the address (?q=), so it's still there on coming back to the page. */
export function useSearchParam() {
  const route = useRoute()
  const router = useRouter()
  return computed({
    get: () => (typeof route.query.q === 'string' ? route.query.q : ''),
    set: (v: string) => void router.replace({query: {...route.query, q: v || undefined}}),
  })
}
