import {eq} from 'drizzle-orm'
import {db, schema, pool} from '../db/index.ts'
const r = await db.select({kind: schema.serverTasks.kind, serverId: schema.serverTasks.serverId, at: schema.serverTasks.createdAt}).from(schema.serverTasks).where(eq(schema.serverTasks.status, 'running'))
console.log(JSON.stringify(r))
await pool.end()
