// The naming rule for app hostnames (see hostnames.ts), apart from the database so it can be tested on its own.

/** One DNS label: what a main name, and each hostname's first part, must be. */
export const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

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
      out.set(c.id, first ? main : `${main}-${c.defaultPrefix}`)
      first = false
    }
  }
  return out
}
