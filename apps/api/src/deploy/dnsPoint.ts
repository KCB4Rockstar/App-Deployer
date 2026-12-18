// Pointing a set of hostnames' A records somewhere else in the base zone (a deployment moving servers).
import {zoneDns} from '../providers/dns.ts'
import {type Job, JobError} from './jobs.ts'
import {baseZone, dnsJobError} from './deployments.ts'

type DnsChange = {host: string; from?: string; to: string}

/**
 * Points the hosts' A records (only those pointing at `from`, when given) at `to` with the TTL. A host outside the
 * base zone is listed for doing by hand. `strict`: a host with no such record is an error; `create`: a host with no
 * record at all gets one.
 */
export async function pointDns(
  job: Job,
  hosts: string[],
  change: {from: string | null; to: string | null; ttl: number; strict?: boolean; create?: boolean},
) {
  const zone = await baseZone()
  const dns = await zoneDns(zone)
  const records = await dns.records(zone.domain).catch(dnsJobError)
  const manual: DnsChange[] = []
  for (const host of hosts) {
    if (!host.endsWith('.' + zone.domain)) {
      if (change.to) manual.push({host, to: change.to})
      continue
    }
    const name = host.slice(0, -(zone.domain.length + 1))
    const matching = records.filter((r) => r.name === name && r.type === 'A' && (!change.from || r.data === change.from))
    if (!matching.length && change.create && change.to && !records.some((r) => r.name === name)) {
      await dns.create(zone.domain, {type: 'A', name, data: change.to, ttl: change.ttl}).catch(dnsJobError)
      await job.log(`Created DNS ${host} → ${change.to} (TTL ${change.ttl}s)`)
      continue
    }
    if (!matching.length) {
      if (change.strict) throw new JobError(`${host} has no A record pointing at ${change.from}, so its DNS can't be moved; check it in the DNS provider`)
      await job.log(`! No A record for ${host}${change.from ? ` pointing at ${change.from}` : ''}; left alone`)
      continue
    }
    for (const r of matching) {
      await dns.update(zone.domain, r.id, {...(change.to ? {data: change.to} : {}), ttl: change.ttl}).catch(dnsJobError)
      await job.log(change.to ? `DNS ${host} → ${change.to} (TTL ${change.ttl}s)` : `DNS ${host}: TTL now ${change.ttl}s`)
    }
  }
  for (const m of manual) await job.log(`! ${m.host} isn't in ${zone.domain}: point its DNS at ${m.to} yourself`)
}
