import {drizzle} from 'drizzle-orm/node-postgres'
import pg from 'pg'
import {env} from '../env.ts'
import * as schema from './schema.ts'
import * as authSchema from './auth-schema.ts'

export const pool = new pg.Pool({connectionString: env.DATABASE_URL, max: 10})
export const db = drizzle(pool, {schema: {...schema, ...authSchema}})
export type Db = typeof db
export {schema, authSchema}
