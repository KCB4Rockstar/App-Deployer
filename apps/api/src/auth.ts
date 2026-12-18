// Dashboard sign-in, by username and password. There is no public sign-up: on a new install the dashboard creates the
// user "admin" (users.ts) and prints its password once, and admin creates everyone else under Settings → Users.
// Each user adds a TOTP authenticator and/or a passkey from Settings → Security.
import {betterAuth} from 'better-auth'
import {drizzleAdapter} from 'better-auth/adapters/drizzle'
import {twoFactor, username} from 'better-auth/plugins'
import {passkey} from '@better-auth/passkey'
import {db} from './db/index.ts'
import * as authSchema from './db/auth-schema.ts'
import {env} from './env.ts'

const webOrigin = new URL(env.WEB_ORIGIN)

export const auth = betterAuth({
  appName: 'App Deployer',
  baseURL: env.WEB_ORIGIN, // the web app proxies /api/auth to this server, so cookies stay first-party
  basePath: '/api/auth',
  secret: env.BETTER_AUTH_SECRET,
  trustedOrigins: [env.WEB_ORIGIN, ...env.EXTRA_ORIGINS],
  database: drizzleAdapter(db, {provider: 'pg', schema: authSchema}),
  emailAndPassword: {enabled: true, disableSignUp: true, minPasswordLength: 8},
  session: {expiresIn: 60 * 60 * 12, updateAge: 60 * 60},
  // Password attempts keep Better Auth's own stricter limit (3 per 10 seconds per address). The session check is left
  // out: the dashboard asks it on every page change, a few open tabs passed 30 a minute, and a refused check looked
  // like being signed out, so even a correct sign-in went straight back to the login page.
  rateLimit: {enabled: true, window: 60, max: 30, customRules: {'/get-session': false}},
  advanced: {useSecureCookies: webOrigin.protocol === 'https:'},
  plugins: [
    username({minUsernameLength: 3, maxUsernameLength: 30}),
    twoFactor({issuer: 'App Deployer'}),
    passkey({rpID: webOrigin.hostname, rpName: 'App Deployer', origin: env.WEB_ORIGIN}),
  ],
})

export type Session = typeof auth.$Infer.Session
