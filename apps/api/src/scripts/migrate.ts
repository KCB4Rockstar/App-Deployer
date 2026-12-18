import {fileURLToPath} from 'node:url'
import {migrate} from 'drizzle-orm/node-postgres/migrator'
import {db, pool} from '../db/index.ts'

// fileURLToPath decodes %20 and drive letters, so a checkout under a path with spaces works.
await migrate(db, {migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url))})
console.log('migrations applied')
await pool.end()
