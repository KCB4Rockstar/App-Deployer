import {z} from 'zod'

const Env = z.object({
  DATABASE_URL: z.string().url(),
  /** 32 bytes, base64-encoded; or any longer random secret, from which the key is derived (crypto.ts). */
  MASTER_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32 || v.length >= 43, 'must be 32 bytes base64-encoded, or a random secret of 43+ characters'),
  BETTER_AUTH_SECRET: z.string().min(32, 'use at least 32 random characters'),
  WEB_ORIGIN: z.string().url(),
  /** Other origins allowed to sign in, comma-separated (e.g. http://localhost:4100 while WEB_ORIGIN is a tunnel). */
  EXTRA_ORIGINS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean))
    .pipe(z.array(z.string().url())),
  PORT: z.coerce.number().int().default(4100),
  /** Where the dashboard listens. Keep 127.0.0.1 behind a reverse proxy on the same machine (Caddy on a droplet). */
  HOST: z.string().default('127.0.0.1'),
  /** The agent endpoint's own port, or 0 to serve it on PORT with everything else (the dashboard's image does). */
  AGENT_PORT: z.coerce.number().int().default(4101),
  /** Where the agent endpoint listens. 127.0.0.1 too when Caddy terminates TLS in front of it. */
  AGENT_HOST: z.string().default('0.0.0.0'),
  /** Where agents connect. Without it: WEB_ORIGIN's host, wss://<host>/agent/ws (for AGENT_PORT=0). */
  AGENT_PUBLIC_URL: z.string().url().optional(),
  /** The dashboard's own version, set in its image (empty when run from a checkout). */
  APP_VERSION: z.string().default(''),
})

const parsed = Env.safeParse(process.env)
if (!parsed.success) {
  console.error('Invalid environment. Fix apps/api/.env (see .env.example):')
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`)
  process.exit(1)
}

export const env = {
  ...parsed.data,
  AGENT_PUBLIC_URL:
    parsed.data.AGENT_PUBLIC_URL ?? `${parsed.data.WEB_ORIGIN.replace(/^http/, 'ws').replace(/\/$/, '')}/agent/ws`,
}
