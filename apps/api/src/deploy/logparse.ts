// Turns what a Node backend wrote to its error output into separate problems: one per error with its stack trace and
// the object Node prints after it (a Sequelize error's sql, a pg error's code). A crash's "file:line / code / ^" lead-in
// and Node's closing "Node.js vNN" line are kept with the error they belong to.

export type ParsedKind = 'crash' | 'error' | 'syntax' | 'db_error' | 'unhandled'
export type ParsedError = {kind: ParsedKind; title: string; detail: string; at: Date | null; fingerprint: string}

const MAX_LINES = 120
const MAX_DETAIL = 8000
/** pm2's log_date_format prefix, e.g. "2024-05-01T10:00:00: " or "2024-05-01 10:00:00 +04:00: ". */
const PM2_DATE = /^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?: ?(?:Z|[+-]\d\d:?\d\d))?): /
/** docker logs --timestamps prefix. */
const DOCKER_TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) /
const FILE_LINE = /^(?:\/|[A-Za-z]:\\|file:\/\/).*:\d+$/
const NOISE = /DeprecationWarning|ExperimentalWarning|MaxListenersExceededWarning|^\(Use `node --trace-|^\(node:\d+\) (?:\[\w+\] )?\w*Warning:/
/** A plain-text log line that says it's routine: "INFO …", "2026-12-20T05:20:38Z WARN [Better Auth]: …". */
const QUIET_TEXT = /^(?:[\d:./TZ+-]+\s+){0,2}\[?(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING)\]?(?:\s|:)/

/**
 * A structured (JSON) log line, as Caddy, pino, zap or bunyan write them: whether its level says it's routine
 * (debug, info, warn; pino's numbers below 50), and its message. Servers such as Caddy log everything to stderr, so
 * the level, not the stream, says what's an error. Null when the line isn't one.
 */
export function structuredLine(text: string): {quiet: boolean; message: string} | null {
  const t = text.trim()
  if (!t.startsWith('{') || !t.endsWith('}')) return null
  let o: Record<string, unknown>
  try {
    o = JSON.parse(t)
  } catch {
    return null
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const level = o.level ?? o.lvl ?? o.severity ?? o.log_level
  let quiet = false
  if (typeof level === 'number') quiet = level < 50
  else if (typeof level === 'string') quiet = /^(trace|debug|info|notice|warn|warning)$/i.test(level)
  else return null
  const msg = [o.msg, o.message].find((m) => typeof m === 'string') as string | undefined
  const err = typeof o.error === 'string' ? o.error : typeof o.err === 'string' ? o.err : (o.err as {message?: unknown} | undefined)?.message
  const message = [msg, typeof err === 'string' ? err : undefined].filter(Boolean).join(': ') || t
  return {quiet, message}
}

type Line = {text: string; at: Date | null}

function splitLines(text: string, timestamps: 'docker' | 'pm2'): Line[] {
  const out: Line[] = []
  for (const raw of text.split('\n')) {
    let text = raw.replace(/\r$/, '')
    let at: Date | null = null
    const m = (timestamps === 'docker' ? DOCKER_TS : PM2_DATE).exec(text)
    if (m) {
      const d = new Date(m[1]!.replace(' ', 'T'))
      if (!Number.isNaN(d.getTime())) at = d
      text = text.slice(m[0].length)
    }
    out.push({text, at})
  }
  return out
}

/** Whether the line continues the error before it rather than starting a new one. */
function continues(text: string, depth: number) {
  if (depth > 0) return true
  return /^\s/.test(text) || /^[}\])]/.test(text) || text.startsWith('at ')
}

function bracketDelta(text: string) {
  // Rough: quoted strings are dropped first so a brace inside a message doesn't count.
  const bare = text.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '')
  let d = 0
  for (const ch of bare) {
    if (ch === '{' || ch === '[') d++
    else if (ch === '}' || ch === ']') d--
  }
  return d
}

/** The same problem in other words: numbers, ids and quoted values blanked, so repeats group together. */
export function normalise(title: string) {
  return title
    .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '?')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '#')
    .replace(/\b0x[0-9a-f]+\b/gi, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

export function classify(title: string, detail: string): ParsedKind {
  const all = `${title}\n${detail}`
  if (/^SyntaxError\b/m.test(all)) return 'syntax'
  if (/FATAL ERROR|JavaScript heap out of memory|uncaughtException|EADDRINUSE|^Node\.js v\d/m.test(all)) return 'crash'
  if (/Sequelize\w*Error|^error: |\bPostgresError\b|relation ".*" does not exist|column ".*" does not exist|too many clients|remaining connection slots|ECONNREFUSED.*5432|Connection terminated|deadlock detected|canceling statement due to statement timeout/m.test(all))
    return 'db_error'
  if (/unhandledRejection|UnhandledPromiseRejection|Unhandled Rejection/i.test(all)) return 'unhandled'
  return 'error'
}

/** Blocks with no letters (a lone brace, a stray caret) aren't errors. */
const meaningful = (s: string) => /[A-Za-z]{3}/.test(s)

export function parseErrorLog(text: string, timestamps: 'docker' | 'pm2'): ParsedError[] {
  const lines = splitLines(text, timestamps)
  const blocks: Line[][] = []
  let depth = 0
  for (const l of lines) {
    if (l.text.trim() === '') {
      depth = 0
      blocks.push([])
      continue
    }
    const cur = blocks.at(-1)
    if (cur && cur.length && cur.length < MAX_LINES && continues(l.text, depth)) cur.push(l)
    else blocks.push([l])
    depth = Math.max(0, depth + bracketDelta(l.text))
  }

  const out: ParsedError[] = []
  let lead: Line[] = []
  for (const b of blocks) {
    if (!b.length) continue
    const first = b[0]!.text
    // A crash's "/app/x.js:12 / throw err / ^" goes with the error after it.
    if (FILE_LINE.test(first)) {
      lead = b
      continue
    }
    // Node's last words after an uncaught error belong to the error above.
    if (/^Node\.js v\d/.test(first)) {
      const prev = out.at(-1)
      if (prev) {
        prev.kind = prev.kind === 'syntax' ? 'syntax' : 'crash'
        prev.title = prev.title.startsWith('Crashed: ') ? prev.title : `Crashed: ${prev.title}`.slice(0, 300)
      }
      continue
    }
    if (!meaningful(first) || NOISE.test(first) || QUIET_TEXT.test(first)) {
      lead = []
      continue
    }
    const structured = structuredLine(first)
    if (structured?.quiet) {
      lead = []
      continue
    }
    const all = [...lead, ...b]
    lead = []
    const title = (structured?.message ?? first).trim().slice(0, 300)
    let detail = all.map((l) => l.text).join('\n')
    if (detail.length > MAX_DETAIL) detail = detail.slice(0, MAX_DETAIL) + '\n…'
    const kind = classify(title, detail)
    out.push({kind, title, detail, at: all.find((l) => l.at)?.at ?? null, fingerprint: `${kind}:${normalise(title)}`})
  }
  return out
}
