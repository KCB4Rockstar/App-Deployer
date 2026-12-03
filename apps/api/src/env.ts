import {z} from 'zod'

const Env = z.object({
  DATABASE_URL: z.string().url(),
  MASTER_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
  BETTER_AUTH_SECRET: z.string().min(32, 'use at least 32 random characters'),
  WEB_ORIGIN: z.string().url(),
  /** Other origins allowed to sign in, comma-separated (e.g. http://localhost:4000 while WEB_ORIGIN is a tunnel). */
  EXTRA_ORIGINS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean))
    .pipe(z.array(z.string().url())),
  PORT: z.coerce.number().int().default(4000),
  /** Where the dashboard listens. Keep 127.0.0.1 behind a reverse proxy on the same machine (Caddy on a droplet). */
  HOST: z.string().default('127.0.0.1'),
  AGENT_PORT: z.coerce.number().int().default(4001),
  /** Where the agent endpoint listens. 127.0.0.1 too when Caddy terminates TLS in front of it. */
  AGENT_HOST: z.string().default('0.0.0.0'),
  AGENT_PUBLIC_URL: z.string().url(),
})

const parsed = Env.safeParse(process.env)
if (!parsed.success) {
  console.error('Invalid environment. Fix apps/api/.env (see .env.example):')
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`)
  process.exit(1)
}

export const env = parsed.data
