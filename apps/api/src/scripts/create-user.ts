// Creates a dashboard user. Public sign-up is disabled, so this is the only way in.
//   pnpm user:create <email> "<name>"
// The password is read from the terminal without echo, never from arguments (they end up in shell history).
import {createInterface} from 'node:readline'
import {auth} from '../auth.ts'
import {pool} from '../db/index.ts'

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({input: process.stdin, output: process.stdout, terminal: true})
    const out = rl as unknown as {_writeToOutput: (s: string) => void}
    let prompted = false
    out._writeToOutput = (s: string) => {
      if (!prompted) {
        process.stdout.write(s)
        prompted = true
      }
    }
    rl.question(question, (answer) => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer)
    })
  })
}

const [email, name] = process.argv.slice(2)
if (!email || !name) {
  console.error('usage: pnpm user:create <email> "<name>"')
  process.exit(1)
}

const password = await askHidden('Password (min 12 chars): ')
if (password.length < 12) {
  console.error('Password must be at least 12 characters.')
  process.exit(1)
}
if ((await askHidden('Repeat password: ')) !== password) {
  console.error('Passwords differ.')
  process.exit(1)
}

const ctx = await auth.$context
if (await ctx.internalAdapter.findUserByEmail(email)) {
  console.error(`${email} already exists.`)
  process.exit(1)
}
const user = await ctx.internalAdapter.createUser({email, name, emailVerified: true}, {method: 'admin'})
await ctx.internalAdapter.linkAccount({
  userId: user.id,
  providerId: 'credential',
  accountId: user.id,
  password: await ctx.password.hash(password),
})
console.log(`Created ${email}. Sign in, then add a passkey or authenticator under Settings → Security.`)
await pool.end()
