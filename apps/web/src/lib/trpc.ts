import {createTRPCClient, httpBatchLink, TRPCClientError} from '@trpc/client'
import type {AppRouter} from '@deployer/api'
import {router} from '@/router'

export const trpc = createTRPCClient<AppRouter>({
  links: [
    httpBatchLink({
      url: '/trpc',
      // The nginx in front of the public tunnel answers 414 to batched GET URLs past roughly 500 characters, so
      // bigger batches are split into several requests.
      maxURLLength: 400,
      fetch: async (url, init) => {
        const res = await fetch(url, {...init, credentials: 'include'})
        // Session expired: send the user to sign in, then back here.
        if (res.status === 401 && router.currentRoute.value.name !== 'login')
          router.push({name: 'login', query: {next: router.currentRoute.value.fullPath}})
        return res
      },
    }),
  ],
})

export function errorMessage(e: unknown): string {
  if (e instanceof TRPCClientError || e instanceof Error) return readableIssues(e.message) ?? e.message
  return String(e)
}

/** A refused input arrives as zod's issue list in JSON; shown as "title: too long (at most 120 characters)" instead. */
function readableIssues(message: string): string | null {
  if (!message.startsWith('[')) return null
  try {
    const issues = JSON.parse(message) as {path?: (string | number)[]; message?: string; code?: string; maximum?: number; minimum?: number; origin?: string}[]
    if (!Array.isArray(issues) || !issues.length) return null
    return issues
      .map((i) => {
        const field = i.path?.filter((p) => typeof p === 'string').join('.') || 'input'
        let what = i.message ?? 'not accepted'
        if (i.code === 'too_big' && i.origin === 'string' && i.maximum != null) what = `too long (at most ${i.maximum} characters)`
        else if (i.code === 'too_small' && i.origin === 'string' && i.minimum != null) what = `too short (at least ${i.minimum} characters)`
        return `${field}: ${what}`
      })
      .join('; ')
  } catch {
    return null
  }
}
