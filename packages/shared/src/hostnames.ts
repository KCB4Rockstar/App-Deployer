/** Parses `<prefix>.<codename>.<baseDomain>`, the convention every deployment hostname follows. */
export function parseManagedHostname(host: string, baseDomain: string): {prefix: string; codename: string} | null {
  const h = host.toLowerCase().replace(/\.$/, '')
  const suffix = '.' + baseDomain.toLowerCase()
  if (!h.endsWith(suffix)) return null
  const parts = h.slice(0, -suffix.length).split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  return {prefix: parts[0], codename: parts[1]}
}
