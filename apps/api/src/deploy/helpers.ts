// Small pure helpers kept apart from the modules that touch the database, so they can be tested on their own.

/** The most recent start time at or before `now`. */
export function lastDue(now: Date, hourUtc: number) {
  const due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc))
  if (due > now) due.setUTCDate(due.getUTCDate() - 1)
  return due
}

/** The next start time after `now`. */
export function nextDue(now: Date, hourUtc: number) {
  const due = lastDue(now, hourUtc)
  due.setUTCDate(due.getUTCDate() + 1)
  return due
}

// Cloudflare's proxy addresses (cloudflare.com/ips-v4). A proxied ("orange cloud") record answers with these
// instead of the server's address.
const CLOUDFLARE = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
]
const ipNum = (ip: string) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0)
const inCidr = (ip: string, cidr: string) => {
  const [base, bits] = cidr.split('/') as [string, string]
  const size = 2 ** (32 - Number(bits))
  return Math.floor(ipNum(ip) / size) === Math.floor(ipNum(base) / size)
}
export const isCloudflare = (ip: string) => CLOUDFLARE.some((c) => inCidr(ip, c))

/** Which wave a client goes in by default: test and demo clients first. */
export const defaultWave = (codename: string) => (/demo|test|pilot|staging/.test(codename) ? 1 : 2)
