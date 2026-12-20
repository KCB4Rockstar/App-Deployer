// Envelope encryption for secrets stored in the control-plane DB (provider tokens, tunnel tokens, deployment env).
// Each value gets its own random data key. The value is encrypted with the data key, and the data key with the
// master key (AES-256-GCM both times). Moving the master key to KMS/Vault later only changes wrapKey/unwrapKey.
import {createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual} from 'node:crypto'
import {env} from './env.ts'

// A MASTER_KEY of 32 bytes (base64) is the key itself. Any other (a secret the deploy form generated for the
// dashboard's own deployment) is hashed into one.
const rawKey = Buffer.from(env.MASTER_KEY, 'base64')
const masterKey = rawKey.length === 32 ? rawKey : createHash('sha256').update(env.MASTER_KEY, 'utf8').digest()
const VERSION = 'v1'

function seal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

function open(key: Buffer, sealed: Buffer): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12))
  decipher.setAuthTag(sealed.subarray(12, 28))
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()])
}

/** Returns `v1.<wrapped data key>.<ciphertext>`, both base64url. */
export function encryptSecret(plaintext: string): string {
  const dataKey = randomBytes(32)
  const wrapped = seal(masterKey, dataKey)
  const body = seal(dataKey, Buffer.from(plaintext, 'utf8'))
  return [VERSION, wrapped.toString('base64url'), body.toString('base64url')].join('.')
}

export function decryptSecret(stored: string): string {
  const [version, wrapped, body] = stored.split('.')
  if (version !== VERSION || !wrapped || !body) throw new Error('Unrecognized secret format')
  const dataKey = open(masterKey, Buffer.from(wrapped, 'base64url'))
  return open(dataKey, Buffer.from(body, 'base64url')).toString('utf8')
}

/** Agent tokens are only ever compared, never read back, so they are hashed instead of encrypted. */
/** Encrypts a blob with the master key itself: only a dashboard holding the same key can open it (a handover). */
export const sealWithMasterKey = (plaintext: Buffer) => seal(masterKey, plaintext)
export const openWithMasterKey = (sealed: Buffer) => open(masterKey, sealed)
/** Names the master key without revealing it, so two dashboards can tell they hold the same one. */
export const masterKeyId = () => createHash('sha256').update('app-deployer master key id\n').update(masterKey).digest('hex').slice(0, 16)

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function tokensEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function newAgentToken(): string {
  return 'dpagt_' + randomBytes(32).toString('base64url')
}
