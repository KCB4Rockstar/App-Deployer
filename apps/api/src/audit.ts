import {db, schema} from './db/index.ts'

type Actor = {id: string; email: string; label?: string} | null

/** Records who did what. `details` must never contain secret values. */
export async function audit(
  actor: Actor,
  action: string,
  target: string | null,
  details: Record<string, unknown> | null = null,
  ip: string | null = null,
) {
  await db.insert(schema.auditLog).values({
    actorId: actor?.id ?? null,
    actorLabel: actor?.label ?? actor?.email ?? 'system',
    action,
    target,
    details,
    ip,
  })
}
