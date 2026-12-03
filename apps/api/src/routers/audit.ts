// The audit log, filterable by who, what and when, with an export of everything a filter matches.
import {z} from 'zod'
import {and, desc, eq, gte, ilike, like, lt, or, sql} from 'drizzle-orm'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'

const a = schema.auditLog
const Filters = z.object({
  actor: z.string().max(200).optional(),
  /** An action, or a group of them: "deployment" matches deployment.deploy, deployment.rollback... */
  action: z.string().max(100).optional(),
  search: z.string().trim().max(100).default(''),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
})

function where(f: z.infer<typeof Filters>, before?: string) {
  const text = f.search ? `%${f.search.replace(/[\\%_]/g, (c) => '\\' + c)}%` : null
  return and(
    f.actor ? eq(a.actorLabel, f.actor) : undefined,
    f.action ? (f.action.includes('.') ? eq(a.action, f.action) : like(a.action, `${f.action}.%`)) : undefined,
    text ? or(ilike(a.target, text), ilike(sql`${a.details}::text`, text), ilike(a.action, text)) : undefined,
    f.from ? gte(a.at, new Date(f.from)) : undefined,
    f.to ? lt(a.at, new Date(f.to)) : undefined,
    before ? lt(a.at, new Date(before)) : undefined,
  )
}

export const auditRouter = router({
  list: protectedProcedure.input(Filters.extend({before: z.string().datetime().optional()})).query(async ({input}) => {
    const PAGE = 100
    const rows = await db.select().from(a).where(where(input, input.before)).orderBy(desc(a.at)).limit(PAGE + 1)
    return {items: rows.slice(0, PAGE), hasMore: rows.length > PAGE}
  }),

  /** Who has done anything, and the actions there are, for the filters. */
  facets: protectedProcedure.query(async () => {
    const actors = await db.selectDistinct({actor: a.actorLabel}).from(a)
    const actions = await db.selectDistinct({action: a.action}).from(a)
    return {actors: actors.map((x) => x.actor).sort(), actions: actions.map((x) => x.action).sort()}
  }),

  /** Everything the filters match, up to 20,000 entries, for a CSV download. */
  export: protectedProcedure.input(Filters).query(({input}) => db.select().from(a).where(where(input)).orderBy(desc(a.at)).limit(20_000)),
})
