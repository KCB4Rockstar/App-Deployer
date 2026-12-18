// The naming rule for app hostnames (see hostnames.ts), apart from the database so it can be tested on its own.

/** One DNS label: what a main name, and each hostname's first part, must be. */
export const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

/** The main name meaning the zone itself: fellaguy.in (and www.fellaguy.in), the other components <prefix>.fellaguy.in. */
export const APEX = '@'

/** Whether a main name is allowed: one label, or the zone itself. */
export const isMainName = (m: string) => m === APEX || LABEL.test(m)

/** A component's hostnames from its label (see appLabels): the zone itself comes with its www name. */
export const labelHosts = (label: string, domain: string) => (label === APEX ? [domain, `www.${domain}`] : [`${label}.${domain}`])

type Comp = {id: string; kind: string; defaultPrefix: string}

/**
 * The first label of each component's hostname (null for workers). `taken`: the deployment already has a web
 * component, so even the first one here gets a suffix.
 */
export function appLabels(main: string, comps: Comp[], taken = false): Map<string, string | null> {
  const out = new Map<string, string | null>()
  let first = !taken
  for (const c of comps) {
    if (c.kind === 'worker') out.set(c.id, null)
    else {
      out.set(c.id, first ? main : main === APEX ? c.defaultPrefix : `${main}-${c.defaultPrefix}`)
      first = false
    }
  }
  return out
}

/** A name in the zone relative to it, as DNS records give it ('@' for the zone itself). */
export const relativeName = (h: string, domain: string) => (h === domain ? '@' : h.slice(0, -(domain.length + 1)))
export const inZone = (h: string, domain: string) => h === domain || h.endsWith('.' + domain)

/** The host a record points at, for record types that name one (SRV, MX, NS…), without its final dot. */
export function recordTarget(r: {type: string; data: string}) {
  if (!['SRV', 'MX', 'NS', 'HTTPS', 'SVCB'].includes(r.type)) return null
  return r.data.trim().split(/\s+/).at(-1)?.replace(/\.$/, '').toLowerCase() ?? null
}
