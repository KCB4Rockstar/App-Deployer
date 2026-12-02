import type {CommandArgs} from '@vec/shared'

const SETUP_LABELS: Record<string, string> = {swap: 'Swap file', docker: 'Docker', caddy: 'Caddy', meilisearch: 'Meilisearch'}

/** A one-line name for a server task, from its kind and (secret-free) args. */
export function taskLabel(t: {kind: string; args: CommandArgs | null}) {
  const a = t.args ?? {}
  switch (t.kind) {
    case 'agentUpdate':
      return `Update agent to ${a.version ?? '?'}`
    case 'setup':
      return `Set up ${(a.steps ?? []).map((s) => SETUP_LABELS[s] ?? s).join(', ')}`
    case 'provision':
      return 'Create database, DNS and first deploy'
    case 'deploy':
      return `Deploy ${a.deploy?.component ?? ''} ${a.deploy?.version ?? ''}`.trim()
    case 'componentAction':
      return `${capitalize(a.componentAction?.action ?? 'action')} ${a.componentAction?.component ?? ''}`.trim()
    case 'removeDeployment':
      return `Remove ${a.removeDeployment?.code ?? 'deployment'}`
    default:
      return t.kind
  }
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export const taskTone = (s: string) => (s === 'succeeded' ? 'ok' : s === 'failed' ? 'bad' : 'warn') as 'ok' | 'bad' | 'warn'
