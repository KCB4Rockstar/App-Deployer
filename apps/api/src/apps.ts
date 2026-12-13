import {eq} from 'drizzle-orm'
import {db, schema} from './db/index.ts'

export {VEC_APP_KEY} from './db/schema.ts'

let vecId: string | null = null

/** The VEC app's id (created by migration 0037; never changes, so it's kept after the first lookup). */
export async function vecAppId(): Promise<string> {
  if (vecId) return vecId
  const [row] = await db.select({id: schema.apps.id}).from(schema.apps).where(eq(schema.apps.key, schema.VEC_APP_KEY))
  if (!row) throw new Error('The VEC app is missing (database migration 0037 not applied)')
  vecId = row.id
  return vecId
}

export async function appByKey(key: string) {
  const [row] = await db.select().from(schema.apps).where(eq(schema.apps.key, key))
  return row ?? null
}
