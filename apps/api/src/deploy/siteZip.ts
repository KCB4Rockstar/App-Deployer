// Reading an uploaded site's zip without unpacking it: its file list (from the zip's central directory) and the text
// of a few small files, then working out which folder is the site, which file "/" should serve, and whether it's a
// built single-page app. The agent does the unpacking on the server.
import {open} from 'node:fs/promises'
import {inflateRawSync} from 'node:zlib'

export type ZipEntry = {name: string; size: number; compressed: number; method: number; offset: number; dir: boolean}

/** The zip's entries. Throws when it isn't a zip (or one this can't read, such as a split archive). */
export async function zipEntries(file: string): Promise<ZipEntry[]> {
  const fh = await open(file, 'r')
  try {
    const {size} = await fh.stat()
    const tailLen = Math.min(size, 65_557 + 20)
    const tail = Buffer.alloc(tailLen)
    await fh.read(tail, 0, tailLen, size - tailLen)
    let eocd = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw new Error("This isn't a zip file")
    let count = tail.readUInt16LE(eocd + 10)
    let cdSize = tail.readUInt32LE(eocd + 12)
    let cdOffset = tail.readUInt32LE(eocd + 16)
    // ZIP64: the real figures are in the zip64 end record the locator points at.
    if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50) {
      const at = Number(tail.readBigUInt64LE(eocd - 20 + 8))
      const rec = Buffer.alloc(56)
      await fh.read(rec, 0, 56, at)
      if (rec.readUInt32LE(0) === 0x06064b50) {
        count = Number(rec.readBigUInt64LE(32))
        cdSize = Number(rec.readBigUInt64LE(40))
        cdOffset = Number(rec.readBigUInt64LE(48))
      }
    }
    if (count > 500_000 || cdSize > 256 * 1024 * 1024) throw new Error('The zip has too many files')
    const cd = Buffer.alloc(cdSize)
    await fh.read(cd, 0, cdSize, cdOffset)
    const out: ZipEntry[] = []
    let p = 0
    for (let n = 0; n < count && p + 46 <= cd.length; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('The zip is damaged')
      const flags = cd.readUInt16LE(p + 8)
      const method = cd.readUInt16LE(p + 10)
      let compressed = cd.readUInt32LE(p + 20)
      let usize = cd.readUInt32LE(p + 24)
      const nameLen = cd.readUInt16LE(p + 28)
      const extraLen = cd.readUInt16LE(p + 30)
      const commentLen = cd.readUInt16LE(p + 32)
      let offset = cd.readUInt32LE(p + 42)
      const nameBuf = cd.subarray(p + 46, p + 46 + nameLen)
      const name = (flags & 0x800 ? nameBuf.toString('utf8') : nameBuf.toString('latin1')).replaceAll('\\', '/')
      // ZIP64 extra field: sizes and offset that didn't fit in 32 bits.
      let e = p + 46 + nameLen
      const end = e + extraLen
      while (e + 4 <= end) {
        const id = cd.readUInt16LE(e)
        const len = cd.readUInt16LE(e + 2)
        if (id === 0x0001) {
          let q = e + 4
          if (usize === 0xffffffff) (usize = Number(cd.readBigUInt64LE(q)), (q += 8))
          if (compressed === 0xffffffff) (compressed = Number(cd.readBigUInt64LE(q)), (q += 8))
          if (offset === 0xffffffff) offset = Number(cd.readBigUInt64LE(q))
        }
        e += 4 + len
      }
      out.push({name, size: usize, compressed, method, offset, dir: name.endsWith('/')})
      p = end + commentLen
    }
    return out
  } finally {
    await fh.close()
  }
}

/** A small file's text (up to 1 MB), or null if it's bigger or stored in a way this can't read. */
export async function zipText(file: string, e: ZipEntry): Promise<string | null> {
  if (e.size > 1024 * 1024 || e.compressed > 2 * 1024 * 1024 || (e.method !== 0 && e.method !== 8)) return null
  const fh = await open(file, 'r')
  try {
    const head = Buffer.alloc(30)
    await fh.read(head, 0, 30, e.offset)
    if (head.readUInt32LE(0) !== 0x04034b50) return null
    const start = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28)
    const data = Buffer.alloc(e.compressed)
    await fh.read(data, 0, e.compressed, start)
    return (e.method === 0 ? data : inflateRawSync(data)).toString('utf8')
  } catch {
    return null
  } finally {
    await fh.close()
  }
}

// ---- what the site is

const JUNK = (name: string) => name.startsWith('__MACOSX/') || /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/.test(name)
const HTML = /\.html?$/i
/** Start files in the order they're picked when there's more than one. */
const ENTRY_ORDER = ['index.html', 'index.htm', 'default.html', 'default.htm', 'home.html', 'main.html']
/** Folders build tools write a finished site to. */
const BUILD_DIRS = new Set(['dist', 'build', 'out', 'www', 'public_html', '_site', 'site'])

export type SiteFolder = {path: string; htmlFiles: string[]; files: number}

export type SiteAnalysis = {
  files: number
  bytes: number
  /** Folders that can be the site (with an HTML file at their top), best first. */
  folders: SiteFolder[]
  /** The suggestions: the site's folder, its start file, and whether it's a single-page app. */
  root: string | null
  entry: string | null
  /** True when there's no obvious start file: the form asks which one. */
  askEntry: boolean
  spa: boolean
  /** What it looks like, in a few words ("A built Vite app"). */
  kind: string | null
  warnings: string[]
}

const depth = (p: string) => (p ? p.split('/').length : 0)
const top = (path: string, name: string) => (path ? name.slice(path.length + 1) : name)

export function pickEntry(htmlFiles: string[]) {
  const lower = new Map(htmlFiles.map((f) => [f.toLowerCase(), f]))
  for (const n of ENTRY_ORDER) if (lower.has(n)) return {entry: lower.get(n)!, ask: false}
  if (htmlFiles.length === 1) return {entry: htmlFiles[0]!, ask: false}
  return {entry: htmlFiles[0] ?? null, ask: htmlFiles.length > 1}
}

/**
 * Works out the site from the zip's file names: the folders with HTML files at their top (the zip's top, and up to
 * two folders down, such as my-app/dist), the best of them, its start file, and whether it's a single-page app.
 * `read` gives a file's text, to look inside the start file.
 */
export async function analyzeSite(entries: ZipEntry[], read: (e: ZipEntry) => Promise<string | null>): Promise<SiteAnalysis> {
  const files = entries.filter((e) => !e.dir && !JUNK(e.name) && !e.name.startsWith('/') && !e.name.split('/').includes('..'))
  const names = files.map((e) => e.name)
  const warnings: string[] = []
  const folders = new Map<string, SiteFolder>()
  const folder = (path: string) => {
    let f = folders.get(path)
    if (!f) folders.set(path, (f = {path, htmlFiles: [], files: 0}))
    return f
  }
  // An HTML file at the top of the zip, or of a folder up to two levels down, makes that folder a candidate.
  for (const n of names) {
    if (!HTML.test(n)) continue
    const parts = n.split('/')
    if (parts.length - 1 <= 2) folder(parts.slice(0, -1).join('/')).htmlFiles.push(parts.at(-1)!)
  }
  for (const f of folders.values()) f.files = names.filter((n) => !f.path || n.startsWith(f.path + '/')).length
  const score = (f: SiteFolder) => {
    let s = 0
    if (pickEntry(f.htmlFiles).entry && !pickEntry(f.htmlFiles).ask) s += 100
    if (f.htmlFiles.some((h) => /^index\.html?$/i.test(h))) s += 50
    if (BUILD_DIRS.has(f.path.split('/').pop() ?? '')) s += 40
    // A source folder (index.html next to package.json and src/) isn't the finished site when a build is there too.
    if (names.includes(f.path ? `${f.path}/package.json` : 'package.json')) s -= 30
    s -= depth(f.path) * 5
    return s
  }
  const list = [...folders.values()].filter((f) => f.htmlFiles.length).sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path))
  for (const f of list) f.htmlFiles.sort((a, b) => a.localeCompare(b))

  const has = (re: RegExp) => names.some((n) => re.test(n))
  if (has(/\.php$/i)) warnings.push("It has PHP files. Only static sites are served here: PHP files would be downloaded, not run.")
  const best = list[0] ?? null
  const source = names.find((n) => /(^|\/)package\.json$/.test(n))
  if (!best) {
    if (source || has(/\.(jsx|tsx|vue|svelte)$/i))
      warnings.push(
        'This looks like the source of an app that needs building first. Build it (npm run build) and zip the folder the build makes (usually dist or build).',
      )
    else warnings.push('There is no HTML file at the top of the zip or in its first two levels of folders.')
    return {files: files.length, bytes: files.reduce((n, e) => n + e.size, 0), folders: [], root: null, entry: null, askEntry: false, spa: false, kind: null, warnings}
  }
  const root = best.path
  const {entry, ask} = pickEntry(best.htmlFiles)
  if (source && !BUILD_DIRS.has(root.split('/').pop() ?? '') && names.includes(root ? `${root}/package.json` : 'package.json'))
    warnings.push(
      "This folder has a package.json: if it's an app's source (Vite, React), its index.html won't work as it is. Build it and zip the dist or build folder instead.",
    )

  // A single-page app: a build tool's output (hashed bundles, a module script) with one HTML file.
  const under = (n: string) => (root ? n.startsWith(root + '/') : true)
  const inRoot = names.filter(under).map((n) => top(root, n))
  let kind: string | null = null
  let spa = false
  const html = entry ? await read(files.find((e) => e.name === (root ? `${root}/${entry}` : entry))!) : null
  const moduleScript = !!html && /<script[^>]+type=["']?module/i.test(html)
  const mount = !!html && /<div[^>]+id=["']?(root|app|__next|svelte)["'\s>]/i.test(html)
  if (inRoot.some((n) => /^assets\/[^/]+-[A-Za-z0-9_-]{6,}\.js$/.test(n))) kind = 'A built Vite app'
  else if (inRoot.some((n) => /^static\/js\/main\.[0-9a-f]+\.js$/.test(n))) kind = 'A built Create React App app'
  else if (inRoot.some((n) => /^_next\//.test(n))) kind = 'An exported Next.js site'
  else if (inRoot.some((n) => /^_astro\//.test(n))) kind = 'A built Astro site'
  else if (moduleScript || mount) kind = 'A built single-page app'
  if (kind && kind !== 'An exported Next.js site' && kind !== 'A built Astro site' && best.htmlFiles.length <= 2) spa = moduleScript || mount || kind !== null
  if (!kind) kind = best.htmlFiles.length > 1 ? `A static site (${best.htmlFiles.length} pages at the top)` : 'A static site'
  if (html && /(src|href)=["']file:/i.test(html)) warnings.push('The start file links to file:// paths, which only work on the computer it was made on.')
  return {files: files.length, bytes: files.reduce((n, e) => n + e.size, 0), folders: list.slice(0, 20), root, entry, askEntry: ask, spa, kind, warnings}
}
