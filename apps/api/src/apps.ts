import {eq} from 'drizzle-orm'
import {db, schema} from './db/index.ts'

export async function appByKey(key: string) {
  const [row] = await db.select().from(schema.apps).where(eq(schema.apps.key, key))
  return row ?? null
}
