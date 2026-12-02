import {createAuthClient} from 'better-auth/vue'
import {twoFactorClient} from 'better-auth/client/plugins'
import {passkeyClient} from '@better-auth/passkey/client'

export const authClient = createAuthClient({
  baseURL: window.location.origin,
  plugins: [twoFactorClient(), passkeyClient()],
})
