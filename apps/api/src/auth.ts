// Dashboard sign-in. Accounts are created only from the CLI (`pnpm user:create`); there is no public sign-up.
// Each user adds a TOTP authenticator and/or a passkey from Settings → Security.
import {betterAuth} from 'better-auth'
import {drizzleAdapter} from 'better-auth/adapters/drizzle'
import {twoFactor} from 'better-auth/plugins'
import {passkey} from '@better-auth/passkey'
import {db} from './db/index.ts'
import * as authSchema from './db/auth-schema.ts'
import {env} from './env.ts'

const webOrigin = new URL(env.WEB_ORIGIN)

export const auth = betterAuth({
  appName: 'VEC Deploy',
  baseURL: env.WEB_ORIGIN, // the web app proxies /api/auth to this server, so cookies stay first-party
  basePath: '/api/auth',
  secret: env.BETTER_AUTH_SECRET,
  trustedOrigins: [env.WEB_ORIGIN, ...env.EXTRA_ORIGINS],
  database: drizzleAdapter(db, {provider: 'pg', schema: authSchema}),
  emailAndPassword: {enabled: true, disableSignUp: true, minPasswordLength: 8},
  session: {expiresIn: 60 * 60 * 12, updateAge: 60 * 60},
  rateLimit: {enabled: true, window: 60, max: 30},
  advanced: {useSecureCookies: webOrigin.protocol === 'https:'},
  plugins: [
    twoFactor({issuer: 'VEC Deploy'}),
    passkey({rpID: webOrigin.hostname, rpName: 'VEC Deploy', origin: env.WEB_ORIGIN}),
  ],
})

export type Session = typeof auth.$Infer.Session
