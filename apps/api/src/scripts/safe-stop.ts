// Stops the running dashboard only if nothing is in progress that a restart would cut off: tasks on servers, backups
// (and their uploads), deployments being set up or deployed. Run it right before every start, including a retry after
// a start that failed: someone may have started something in between.
//
//   pnpm --filter @deployer/api safe-stop        exit 0: stopped (or nothing was running); exit 1: busy, nothing stopped
import {execSync} from 'node:child_process'
import {eq, inArray, or} from 'drizzle-orm'
import {db, pool, schema} from '../db/index.ts'

const PORT = Number(process.env.PORT ?? 4000)

const busy = [
  ...(await db
    .select({what: schema.serverTasks.kind, at: schema.serverTasks.createdAt, by: schema.serverTasks.requestedBy})
    .from(schema.serverTasks)
    .where(eq(schema.serverTasks.status, 'running'))).map((r) => `task ${r.what} (by ${r.by}, started ${r.at.toISOString()})`),
  ...(await db.select({id: schema.backups.id}).from(schema.backups).where(eq(schema.backups.status, 'running'))).map(() => 'a backup'),
  ...(await db
    .select({id: schema.localBackups.id})
    .from(schema.localBackups)
    .where(or(eq(schema.localBackups.status, 'running'), inArray(schema.localBackups.offsite, ['waiting', 'uploading'])))).map(() => 'a local backup or its upload'),
  ...(await db
    .select({status: schema.deployments.status})
    .from(schema.deployments)
    .where(inArray(schema.deployments.status, ['provisioning', 'deploying']))).map((r) => `a deployment ${r.status}`),
]
await pool.end()

if (busy.length) {
  console.error(`Not stopping: ${busy.join('; ')}`)
  process.exit(1)
}

// Windows: whatever listens on the port; elsewhere, fuser. Nothing listening is fine (Get-NetTCPConnection finding
// nothing still exits 1, hence the exit 0).
if (process.platform === 'win32') {
  execSync(
    `powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }; exit 0"`,
    {stdio: 'inherit'},
  )
} else execSync(`fuser -k ${PORT}/tcp || true`, {stdio: 'inherit'})
console.log(`Nothing running; stopped whatever listened on port ${PORT}.`)
