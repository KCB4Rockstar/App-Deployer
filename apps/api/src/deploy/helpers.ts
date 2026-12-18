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

/** How many trailing labels two hostnames share: admin.pilot.example.com and api.pilot.example.com share 3. */
const sharedLabels = (a: string, b: string) => {
  const x = a.split('.').reverse()
  const y = b.split('.').reverse()
  let n = 0
  while (n < x.length && n < y.length && x[n] === y[n]) n++
  return n
}

/**
 * The API hostname a frontend opened on `front` should call: one on the same site, so the browser sends the
 * session cookie (it's SameSite=Lax). Of the API's hostnames, the one sharing the most trailing labels with `front`
 * (at least the domain and its suffix); null if none is on the same site.
 */
export function sameSiteApiHost(front: string, apiHosts: string[]) {
  let best: string | null = null
  let bestN = 1
  for (const h of apiHosts) {
    const n = sharedLabels(front, h)
    if (n > bestN) [best, bestN] = [h, n]
  }
  return best
}

/** The API name to suggest next to a frontend's custom domain: admin.clientdomain.com → api.clientdomain.com. */
export const suggestedApiHost = (front: string) => 'api.' + front.split('.').slice(1).join('.')

/** The port in an nginx proxy_pass (http://127.0.0.1:3015/ → 3015), or null. */
export function portOf(proxyPass: string | null): number | null {
  const m = proxyPass?.match(/:(\d{2,5})(\/|$)/)
  return m ? Number(m[1]) : null
}
