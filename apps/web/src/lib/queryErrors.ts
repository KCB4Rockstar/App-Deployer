// Failed loads from any page, shown once in a banner at the top so a page that doesn't show its own errors still
// says something went wrong. Each message shows once until dismissed or until the same query succeeds again.
import {reactive} from 'vue'
import {QueryCache} from '@tanstack/vue-query'
import {errorMessage} from '@/lib/trpc'

export const queryErrors = reactive(new Map<string, string>())

export const queryCache = new QueryCache({
  onError: (e, q) => {
    // Signed out: the router sends the person to the login page.
    if ((e as {data?: {code?: string}}).data?.code === 'UNAUTHORIZED') return
    // No page is showing it any more (it was left, e.g. a client that was just deleted): nobody to tell.
    if (!q.getObserversCount()) return
    queryErrors.set(q.queryHash, errorMessage(e))
  },
  onSuccess: (_d, q) => {
    queryErrors.delete(q.queryHash)
  },
})
