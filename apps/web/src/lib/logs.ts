// Opens a client backend's live log in its own small window, like a web console. One window per log: opening the
// same log again brings its window forward instead of opening another.
export type LogTarget = {deploymentId: string; component: string} | {serverId: string; pm2Name: string}

export function openLog(target: LogTarget) {
  const q: Record<string, string> = 'deploymentId' in target ? {d: target.deploymentId, c: target.component} : {s: target.serverId, p: target.pm2Name}
  const params = new URLSearchParams(q)
  const name = 'vec-log-' + Object.values(q).join('-').replace(/[^A-Za-z0-9-]/g, '')
  const w = window.open(`/log?${params}`, name, 'popup,width=980,height=600')
  w?.focus()
}
