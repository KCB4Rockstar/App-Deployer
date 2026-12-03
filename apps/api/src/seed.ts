import {and, eq, isNull} from 'drizzle-orm'
import {db, schema} from './db/index.ts'

/** Default components. Inserted once; after that they're edited in Settings → Components and never overwritten. */
const DEFAULT_COMPONENTS = [
  {key: 'backend', name: 'Backend', repo: 'Varion-Technologies/vec-core-backend', kind: 'api', defaultPrefix: 'api', image: 'ghcr.io/varion-technologies/vec-backend', required: true, sort: 1},
  {key: 'admin', name: 'Admin', repo: 'Varion-Technologies/vec-core-admin', kind: 'spa', defaultPrefix: 'admin', image: 'ghcr.io/varion-technologies/vec-admin', required: true, sort: 2},
  {key: 'inventory-assistant', name: 'Inventory Assistant', repo: 'Varion-Technologies/vec-core-inventory-assistant', kind: 'spa', defaultPrefix: 'via', image: 'ghcr.io/varion-technologies/vec-inventory-assistant', required: false, sort: 10},
  {key: 'csr', name: 'CSR', repo: 'darrific/vims-csr', kind: 'spa', defaultPrefix: 'csr', required: false, sort: 11},
] as const

export async function seed() {
  await db.insert(schema.components).values([...DEFAULT_COMPONENTS]).onConflictDoNothing({target: schema.components.key})
  // Components that gained a release image after they were first inserted get it, unless one was set by hand.
  for (const c of DEFAULT_COMPONENTS)
    if ('image' in c)
      await db
        .update(schema.components)
        .set({image: c.image})
        .where(and(eq(schema.components.key, c.key), isNull(schema.components.image)))
}
