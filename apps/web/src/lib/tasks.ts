import type {CommandArgs} from '@deployer/shared'

const SETUP_LABELS: Record<string, string> = {updates: "Updates don't restart apps", swap: 'Swap file', docker: 'Docker', caddy: 'Caddy', 'caddy-local': 'Caddy (behind the tunnel)', 'postgres-local': 'Postgres for apps', 'wsl-mirrored': "WSL's mirrored networking"}

/** Each kind of task by name, for filters and headings. */
const KIND_LABELS: Record<string, string> = {
  agentUpdate: 'Agent update',
  backup: 'Backup',
  cleanup: 'Server cleanup',
  componentAction: 'Restart / stop / start',
  dbmove: 'Database move',
  deploy: 'Deploy',
  domain: 'Custom domain',
  migration: 'Migration',
  move: 'Move to another server',
  provision: 'New deployment',
  pruneImages: 'Remove unused images',
  site: 'Site',
  removeDeployment: 'Remove deployment',
  reportSync: 'Sync reports',
  restore: 'Restore',
  setup: 'Server setup',
  tunnel: 'Tunnel',
  cfTunnel: 'Cloudflare Tunnel',
}

/** A kind of task by name; one not listed above still reads as words ("someKind" → "Some kind"). */
export function taskKindLabel(kind: string) {
  return KIND_LABELS[kind] ?? capitalize(kind.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase())
}

/** A one-line name for a server task, from its kind and (secret-free) args. */
export function taskLabel(t: {kind: string; args: CommandArgs | null}) {
  const a = t.args ?? {}
  switch (t.kind) {
    case 'agentUpdate':
      return `Update agent to ${a.version ?? '?'}`
    case 'setup':
      if (a.setLocalName) return `Name the machine ${a.setLocalName.name}.local`
      return `Set up ${(a.steps ?? []).map((s) => SETUP_LABELS[s] ?? s).join(', ')}`
    case 'provision':
      return 'Create database, DNS and first deploy'
    case 'deploy':
      return `Deploy ${a.deploy?.component ?? ''} ${a.deploy?.version ?? ''}`.trim()
    case 'componentAction':
      return `${capitalize(a.componentAction?.action ?? 'action')} ${a.componentAction?.component ?? ''}`.trim()
    case 'site': {
      const d = (a as {deploySite?: {code: string; release: string}}).deploySite
      const r = (a as {removeSite?: {code: string}}).removeSite
      return d ? `Site ${d.code}: serve ${d.release}` : r ? `Remove the site ${r.code}` : 'Site'
    }
    case 'reportSync':
      return 'Sync the seeded reports'
    case 'removeDeployment':
      return `Back up and remove ${a.removeDeployment?.code ?? 'deployment'}`
    case 'backup':
      if ((a as {clusterBackup?: unknown}).clusterBackup) {
        const c = (a as {clusterBackup: {cluster: string; database?: string; databases?: string[]}}).clusterBackup
        if (c.databases) return c.databases.length === 1 ? `Back up ${c.databases[0]} on ${c.cluster}` : `Back up ${c.databases.length} databases on ${c.cluster}`
        return `Back up ${c.database} on ${c.cluster}`
      }
      return (a as {nightly?: unknown}).nightly ? 'Nightly backup' : 'Back up the database'
    case 'migration':
      return 'Migration step (staging, switch over or back)'
    case 'move': {
      const m = (a as {move?: {from: string; to: string}}).move
      return m ? `Move from ${m.from} to ${m.to}` : 'Move to another server'
    }
    case 'dbmove': {
      const m = (a as {dbMove?: {to: string; switch?: boolean}}).dbMove
      if (m?.switch) return `Switch to the database ${m.to}`
      return m ? `Move the database to ${m.to}` : 'Move the database'
    }
    case 'tunnel': {
      const t = (a as {applyTunnel?: {proxies: unknown[]}}).applyTunnel
      if (!t) return 'Tunnel'
      return t.proxies.length ? `Tunnel: publish ${t.proxies.length / 2} name${t.proxies.length === 2 ? '' : 's'}` : 'Tunnel: stop publishing'
    }
    case 'restore': {
      const to = (a as {restoreTo?: {database: string; cluster: string}}).restoreTo
      if (to) return `Restore a backup into ${to.database} on ${to.cluster}`
      const r = (a as {localDatabase?: {database: string}}).localDatabase
      return r ? `Restore ${r.database} from a backup` : 'Restore the database from a backup'
    }
    case 'cleanup': {
      const c = (a as {serverCleanup?: {dryRun: boolean; apps: unknown[]; sites: unknown[]}}).serverCleanup
      if (!c) return 'Server cleanup'
      const what = `${c.apps.length} pm2 app${c.apps.length === 1 ? '' : 's'}, ${c.sites.length} nginx site${c.sites.length === 1 ? '' : 's'}`
      return c.dryRun ? `Cleanup dry run (${what})` : `Clean up ${what}`
    }
    case 'domain': {
      const d = (a as {domain?: {hostname: string; action: string}}).domain
      return d ? `${d.action === 'remove' ? 'Remove' : 'Connect'} ${d.hostname}` : 'Custom domain'
    }
    default:
      return t.kind
  }
}

const SERVER_KINDS = new Set(['setup', 'agentUpdate', 'refreshInventory', 'tunnel', 'cleanup'])

/**
 * Who a task was for: a deployment's codename, or null for the server's own tasks. Falls back to the codename kept in
 * the task's args, for deployments that have since been removed.
 */
export function taskClient(t: {kind: string; args: CommandArgs | null; client?: string | null}) {
  if (SERVER_KINDS.has(t.kind)) return null
  const a = t.args ?? {}
  return t.client ?? a.removeDeployment?.code ?? a.deploy?.code ?? a.componentAction?.code  ?? (a as {domain?: {code: string}}).domain?.code ?? (a as {nightly?: {code: string}}).nightly?.code ?? (a as {move?: {code: string}}).move?.code ?? (a as {localBackup?: {database: string}}).localBackup?.database ?? (a as {localDatabase?: {database: string}}).localDatabase?.database ?? '(removed deployment)'
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export const taskTone = (s: string) => (s === 'succeeded' ? 'ok' : s === 'failed' ? 'bad' : 'warn') as 'ok' | 'bad' | 'warn'
