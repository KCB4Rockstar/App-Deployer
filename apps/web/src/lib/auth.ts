import {createAuthClient} from 'better-auth/vue'
import {twoFactorClient, usernameClient} from 'better-auth/client/plugins'
import {passkeyClient} from '@better-auth/passkey/client'

export const authClient = createAuthClient({
  baseURL: window.location.origin,
  plugins: [usernameClient(), twoFactorClient(), passkeyClient()],
})
