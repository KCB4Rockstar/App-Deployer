// deployer.json: what an app's repo tells the dashboard about deploying it. It sits at the root of the repo's default
// branch, next to the image workflow (.github/workflows/image.yml), and Settings → Apps reads it from GitHub to make
// the repo deployable (and again on "Update from GitHub"). docs/APP-GUIDE.md is the guide a repo is converted with.
import {z} from 'zod'

const Key = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, 'lowercase letters, digits and dashes, starting with a letter')
const EnvKey = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'UPPER_CASE letters, digits and _')
const ContainerPath = z.string().regex(/^\/[A-Za-z0-9._\/-]{1,200}$/, 'an absolute path in the container').refine((p) => p !== '/' && !p.includes('..'), 'not / and no ..')

export const ManifestComponent = z
  .object({
    /** Unique across all apps; names its containers and settings file. Default: the app's key. */
    key: Key.optional(),
    name: z.string().trim().min(1).max(60).optional(),
    /** service: answers HTTP on `port`, gets a hostname. worker: no port, runs next to the services. */
    kind: z.enum(['service', 'worker']).default('service'),
    /** ghcr.io/<owner>/<name> without a tag. Default: ghcr.io/<owner>/<repo>, lowercased. */
    image: z.string().regex(/^ghcr\.io\/[a-z0-9._-]+\/[a-z0-9._\/-]+$/, 'ghcr.io/<owner>/<name>, lowercase, no tag').optional(),
    port: z.number().int().min(1).max(65535).optional(),
    /** Answers 200 once ready; JSON {"version": "x.y.z"} there is checked against the deployed version. */
    health: z.string().regex(/^\/[A-Za-z0-9._~\/-]{0,200}$/, 'a path starting with /').optional(),
    /** Its hostname is <main name>.<zone> for the first service, <main name>-<prefix>.<zone> for the others. */
    prefix: z
      .string()
      .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/)
      .max(30)
      .optional(),
    /** Part of every deployment of the app (default true). */
    required: z.boolean().default(true),
    /** Gets DATABASE_URL: a Postgres database of its own, made with the deployment. */
    database: z.boolean().default(false),
    /** Run from the new image before it starts, on every deploy (not on rollbacks), e.g. ["npm", "run", "migrate"]. */
    migrate: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
    /** Folders in the container kept across deploys (on the server, owned by uid 1000). */
    volumes: z.array(ContainerPath).max(10).default([]),
  })
  .refine((c) => c.kind !== 'service' || c.port, {message: 'a service needs the port it listens on', path: ['port']})
  .refine((c) => !c.migrate || c.database, {message: 'migrate is for a component with database: true', path: ['migrate']})

export const ManifestSetting = z.object({
  key: EnvKey,
  /** What it is, shown in the deploy form. */
  description: z.string().max(300).optional(),
  /** Filled in for a new deployment ({{url}} is its address, https://<first service's hostname>). */
  value: z.string().max(2000).optional(),
  /** Made up (a random 64-character secret) for a new deployment when it isn't given. */
  generate: z.boolean().default(false),
  /** The deploy form asks for it before deploying (default true, unless it has a value or is generated). */
  required: z.boolean().optional(),
})

export const Manifest = z.object({
  $schema: z.string().optional(),
  /** Shown on the dashboard. Default: the repo's name. */
  name: z.string().trim().min(1).max(60).optional(),
  /** Short, lowercase; in database names (<key>_<codename>). Default: from the repo's name. */
  key: z
    .string()
    .regex(/^[a-z][a-z0-9-]{1,20}$/)
    .optional(),
  description: z.string().max(2000).optional(),
  components: z.array(ManifestComponent).min(1).max(10),
  settings: z.array(ManifestSetting).max(100).default([]),
})
export type Manifest = z.infer<typeof Manifest>
export type ManifestSetting = z.infer<typeof ManifestSetting>

export const MANIFEST_FILE = 'deployer.json'

/** A repo name as an app key: my-Cool_App.v2 → my-cool-app-v2 (cut to 21 characters, starting with a letter). */
export function keyFromRepo(repo: string) {
  const name = repo.split('/').pop()!.toLowerCase()
  const k = name.replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 21).replace(/-+$/, '')
  return k.length >= 2 ? k : `app-${k || 'x'}`.slice(0, 21)
}

/** The manifest's text read and checked; the error says what's wrong, for Settings → Apps. */
export function parseManifest(text: string): {manifest: Manifest; error: null} | {manifest: null; error: string} {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    return {manifest: null, error: `${MANIFEST_FILE} isn't valid JSON: ${(e as Error).message}`}
  }
  const r = Manifest.safeParse(raw)
  if (!r.success) {
    const i = r.error.issues[0]!
    return {manifest: null, error: `${MANIFEST_FILE}: ${i.path.join('.') || '(top)'}: ${i.message}`}
  }
  const keys = r.data.settings.map((s) => s.key)
  const dup = keys.find((k, n) => keys.indexOf(k) !== n)
  if (dup) return {manifest: null, error: `${MANIFEST_FILE}: setting ${dup} is listed twice`}
  const managed = keys.find((k) => k === 'DATABASE_URL' || k === 'PORT' || /^DB2_/.test(k))
  if (managed) return {manifest: null, error: `${MANIFEST_FILE}: ${managed} is set by the dashboard, not the app's settings`}
  return {manifest: r.data, error: null}
}

/** The components rows a manifest makes, with its defaults filled in. */
export function manifestComponents(m: Manifest, repo: string, appKey: string) {
  const [owner, name] = repo.toLowerCase().split('/') as [string, string]
  const rows = m.components.map((c, i) => {
    const key = c.key ?? (m.components.length === 1 ? appKey : `${appKey}-${i + 1}`)
    return {
      key,
      name: c.name ?? (m.components.length === 1 ? (m.name ?? name) : key),
      repo,
      kind: c.kind,
      image: c.image ?? `ghcr.io/${owner}/${name.replace(/[^a-z0-9._-]+/g, '-')}`,
      port: c.kind === 'service' ? (c.port ?? null) : null,
      healthPath: c.kind === 'service' ? (c.health ?? null) : null,
      defaultPrefix: c.prefix ?? (c.kind === 'service' ? (i === 0 ? 'web' : key) : 'worker'),
      required: c.required,
      needsDatabase: c.database,
      migrateCommand: c.migrate ?? null,
      volumes: c.volumes,
      sort: 100 + i,
    }
  })
  const keys = rows.map((r) => r.key)
  const dup = keys.find((k, n) => keys.indexOf(k) !== n)
  if (dup) throw new Error(`${MANIFEST_FILE}: two components are called ${dup}`)
  return rows
}

/** The first settings of a new deployment from what the manifest declares: given values win, secrets are generated. */
export function declaredSettings(m: Manifest | null, given: {key: string; value: string}[], random: () => string) {
  const out = new Map(given.map((s) => [s.key, s.value]))
  for (const s of m?.settings ?? []) {
    if (out.has(s.key)) continue
    if (s.generate) out.set(s.key, random())
    else if (s.value !== undefined) out.set(s.key, s.value)
  }
  return [...out].map(([key, value]) => ({key, value}))
}

/** Declared settings the deploy form must have a value for. */
export const isRequired = (s: ManifestSetting) => s.required ?? (!s.generate && s.value === undefined)

/** {{url}} is https://<the first service's first hostname>; {{url:<component key>}} that component's. Left alone when there's none. */
export function withUrls(
  d: {components: {component: {key: string; sort: number}; link: {hostnames: string[]}}[]},
  settings: Record<string, string>,
) {
  const url = (key?: string) => {
    const comps = [...d.components].sort((a, b) => a.component.sort - b.component.sort)
    const c = key ? comps.find((x) => x.component.key === key) : comps.find((x) => x.link.hostnames.length)
    return c?.link.hostnames[0] ? `https://${c.link.hostnames[0]}` : null
  }
  return Object.fromEntries(
    Object.entries(settings).map(([k, v]) => [k, v.replace(/\{\{url(?::([a-z][a-z0-9-]*))?\}\}/g, (m, key?: string) => url(key) ?? m)]),
  )
}
