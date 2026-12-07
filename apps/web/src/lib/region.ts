// The backend's region settings (VEC_TIMEZONE, VEC_LOCALE, VEC_CURRENCY): what each can be, for the picker.
export type RegionKey = 'VEC_TIMEZONE' | 'VEC_LOCALE' | 'VEC_CURRENCY'
export const REGION_KEYS: RegionKey[] = ['VEC_TIMEZONE', 'VEC_LOCALE', 'VEC_CURRENCY']
export const isRegionKey = (k: string): k is RegionKey => (REGION_KEYS as string[]).includes(k.trim())
export const REGION_DEFAULTS: Record<RegionKey, string> = {VEC_TIMEZONE: 'America/Port_of_Spain', VEC_LOCALE: 'en-TT', VEC_CURRENCY: 'TTD'}

export type RegionOption = {value: string; label: string; detail: string; search: string}

// A fixed moment, so samples don't change while the list is open: 7 Dec 2026, 1:34 pm UTC.
const SAMPLE_AT = new Date('2026-12-07T13:34:00Z')

/** Locales Intl knows have no list of their own; these cover the Caribbean and the usual others. Any valid tag can be typed too. */
const LOCALES = [
  'en-TT', 'en-GY', 'en-JM', 'en-BB', 'en-BS', 'en-BZ', 'en-AG', 'en-LC', 'en-VC', 'en-GD', 'en-DM', 'en-KN', 'en-KY', 'en-BM', 'en-AI',
  'en-VG', 'en-US', 'en-CA', 'en-GB', 'en-IE', 'en-AU', 'en-NZ', 'en-ZA', 'en-IN', 'en-SG', 'en-HK', 'en-PH', 'en-NG', 'en-KE', 'en-GH',
  'es-ES', 'es-MX', 'es-VE', 'es-CO', 'es-PA', 'es-DO', 'es-PR', 'es-US', 'fr-FR', 'fr-CA', 'nl-NL', 'nl-SR', 'pt-BR', 'pt-PT', 'de-DE',
  'it-IT', 'zh-CN', 'hi-IN',
]

function utcOffset(zone: string) {
  const name = new Intl.DateTimeFormat('en-US', {timeZone: zone, timeZoneName: 'longOffset'}).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value
  return name === 'GMT' ? 'UTC+00:00' : (name ?? '').replace('GMT', 'UTC').replace('-', '−')
}

export function validLocale(tag: string) {
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([tag]).length > 0
  } catch {
    return false
  }
}

export function regionOptions(key: RegionKey): RegionOption[] {
  if (key === 'VEC_TIMEZONE') {
    const zones = Intl.supportedValuesOf('timeZone')
    if (!zones.includes('UTC')) zones.push('UTC')
    return zones.map((z) => {
      const now = new Date().toLocaleTimeString('en-US', {timeZone: z, hour: 'numeric', minute: '2-digit'})
      const offset = utcOffset(z)
      const label = z.replace(/_/g, ' ')
      return {value: z, label, detail: `${offset} · now ${now}`, search: `${z} ${label} ${offset}`.toLowerCase()}
    })
  }
  if (key === 'VEC_CURRENCY') {
    const names = new Intl.DisplayNames(['en'], {type: 'currency'})
    return Intl.supportedValuesOf('currency').map((c) => {
      const name = names.of(c) ?? c
      const sample = new Intl.NumberFormat('en', {style: 'currency', currency: c}).format(1234.5)
      return {value: c, label: `${c} · ${name}`, detail: sample, search: `${c} ${name}`.toLowerCase()}
    })
  }
  return LOCALES.filter(validLocale).map(localeOption)
}

export function localeOption(tag: string): RegionOption {
  const name = new Intl.DisplayNames(['en'], {type: 'language'}).of(tag) ?? tag
  const date = SAMPLE_AT.toLocaleDateString(tag, {timeZone: 'UTC'})
  const money = new Intl.NumberFormat(tag, {maximumFractionDigits: 2, minimumFractionDigits: 2}).format(1234.5)
  return {value: tag, label: `${tag} · ${name}`, detail: `${date} · ${money}`, search: `${tag} ${name}`.toLowerCase()}
}
