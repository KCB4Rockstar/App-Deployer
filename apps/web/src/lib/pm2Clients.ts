// Which found clients (the Clients page's pm2 clients, from DNS + nginx) each pm2 app on a server serves.
type Discovered = {codename: string; hostnames: {serverId: string | null; pm2: {name: string} | null}[]}

/** pm2 app name -> the codenames of the found clients it serves on that server. */
export function pm2ClientsOn(clients: Discovered[] | undefined, serverId: string, pm2Names: string[]) {
  const m = new Map<string, string[]>()
  for (const c of clients ?? [])
    for (const h of c.hostnames) {
      if (h.serverId !== serverId || !h.pm2) continue
      const list = m.get(h.pm2.name) ?? []
      if (!list.includes(c.codename)) m.set(h.pm2.name, [...list, c.codename])
    }
  // An app nginx doesn't reach (stopped, or an old copy) still belongs to the client of the same name with an address here.
  for (const name of pm2Names)
    if (!m.has(name) && clients?.some((c) => c.codename === name && c.hostnames.some((h) => h.serverId === serverId))) m.set(name, [name])
  return m
}
