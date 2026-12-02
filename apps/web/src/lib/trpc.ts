import {createTRPCClient, httpBatchLink, TRPCClientError} from '@trpc/client'
import type {AppRouter} from '@vec/api'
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
  if (e instanceof TRPCClientError) return e.message
  if (e instanceof Error) return e.message
  return String(e)
}
