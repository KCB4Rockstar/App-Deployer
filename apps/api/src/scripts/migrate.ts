import {migrate} from 'drizzle-orm/node-postgres/migrator'
import {db, pool} from '../db/index.ts'

await migrate(db, {migrationsFolder: new URL('../../drizzle', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')})
console.log('migrations applied')
await pool.end()
