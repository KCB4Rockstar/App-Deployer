// Creates a dashboard user from the command line. Normally users are created by "admin" under Settings → Users; this is
// for when no one can sign in.
//   pnpm user:create <username> ["<name>"]
// The password is read from the terminal without echo, never from arguments (they end up in shell history).
import {createInterface} from 'node:readline'
import {USERNAME, createUser, usernameTaken} from '../users.ts'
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

const [rawUsername, name] = process.argv.slice(2)
const username = (rawUsername ?? '').trim().toLowerCase()
if (!USERNAME.test(username)) {
  console.error('usage: pnpm user:create <username> ["<name>"]  (username: 3 to 30 letters, digits, dots, underscores)')
  process.exit(1)
}
if (await usernameTaken(username)) {
  console.error(`${username} already exists.`)
  process.exit(1)
}

const password = await askHidden('Password (min 8 chars): ')
if (password.length < 8) {
  console.error('Password must be at least 8 characters.')
  process.exit(1)
}
if ((await askHidden('Repeat password: ')) !== password) {
  console.error('Passwords differ.')
  process.exit(1)
}

await createUser(username, name || username, password)
console.log(`Created ${username}. Sign in, then add a passkey or authenticator under Settings → Security.`)
await pool.end()
