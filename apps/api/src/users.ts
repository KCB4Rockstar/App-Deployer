// Dashboard users. People sign in with a username; the user "admin" is created on a new install and is the one who
// manages the others (Settings → Users).
import {randomBytes} from 'node:crypto'
import {eq, sql} from 'drizzle-orm'
import {auth} from './auth.ts'
import {db, authSchema} from './db/index.ts'

export const ADMIN = 'admin'
/** What the username plugin accepts, lowercased (it stores usernames in lowercase). */
export const USERNAME = /^[a-z0-9_.]{3,30}$/

/** Better Auth needs an email per user. Users created by username get one under .invalid, which no mail can reach. */
const placeholderEmail = (username: string) => `${username}@users.invalid`

export async function usernameTaken(username: string) {
  const [row] = await db.select({id: authSchema.user.id}).from(authSchema.user).where(eq(authSchema.user.username, username))
  return !!row
}

export async function createUser(username: string, name: string, password: string) {
  const ctx = await auth.$context
  const user = await ctx.internalAdapter.createUser({
    email: placeholderEmail(username),
    name,
    emailVerified: true,
    username,
    displayUsername: username,
  } as never, {method: 'admin'} as never)
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: await ctx.password.hash(password),
  })
  return user
}

/** Sets a user's password and signs them out everywhere, so the old password stops working at once. */
export async function setPassword(userId: string, password: string) {
  const ctx = await auth.$context
  const hash = await ctx.password.hash(password)
  const accounts = await ctx.internalAdapter.findAccounts(userId)
  if (accounts.some((a) => a.providerId === 'credential')) await ctx.internalAdapter.updatePassword(userId, hash)
  else await ctx.internalAdapter.linkAccount({userId, providerId: 'credential', accountId: userId, password: hash})
  await db.delete(authSchema.session).where(eq(authSchema.session.userId, userId))
}

export async function deleteUser(userId: string) {
  const ctx = await auth.$context
  await ctx.internalAdapter.deleteUser(userId)
}

/** On a new install (no users at all), creates "admin" with a random password and prints it once to the log. */
export async function ensureAdminUser() {
  const [{n}] = (await db.select({n: sql<number>`count(*)::int`}).from(authSchema.user)) as [{n: number}]
  if (n > 0) return
  const password = randomBytes(12).toString('base64url')
  await createUser(ADMIN, 'Admin', password)
  const line = '='.repeat(72)
  console.log(
    `\n${line}\nApp Deployer: created the user "${ADMIN}" for this new install.\n` +
      `  Username: ${ADMIN}\n  Password: ${password}\n` +
      `Sign in with it, then change the password under Settings → Security. It isn't shown again.\n${line}\n`,
  )
}
