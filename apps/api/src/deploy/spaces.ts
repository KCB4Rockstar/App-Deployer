// The DigitalOcean Spaces bucket database backups go to (Settings → Deploy → Backups). The keys stay here: servers
// get pre-signed URLs for the parts they upload, and people get a short-lived link to download one backup.
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
} from '@aws-sdk/client-s3'
import {getSignedUrl} from '@aws-sdk/s3-request-presigner'
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'

export type BackupTarget = {region: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey: string}

export const SPACES_REGION = /^[a-z]{3}\d$/ // nyc3, sfo3, ams3, fra1, sgp1, syd1...
export const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
export const KEY_PREFIX = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/

/** The configured bucket, or null when backups aren't set up yet. */
export async function backupTarget(): Promise<BackupTarget | null> {
  const rows = await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'backup'))
  const get = (k: string) => {
    const r = rows.find((x) => x.key === k)
    return r ? decryptSecret(r.valueEnc) : ''
  }
  const t = {
    region: get('region'),
    bucket: get('bucket'),
    prefix: get('prefix') || 'app-deployer-backups',
    accessKeyId: get('accessKeyId'),
    secretAccessKey: get('secretAccessKey'),
  }
  return t.region && t.bucket && t.accessKeyId && t.secretAccessKey ? t : null
}

export function spacesClient(t: BackupTarget) {
  return new S3Client({
    region: 'us-east-1', // Spaces ignores it; the endpoint picks the region
    endpoint: `https://${t.region}.digitaloceanspaces.com`,
    credentials: {accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey},
    // Newer SDKs add CRC checksums to every request; a pre-signed part upload from a server can't send them.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
}

/** Writes and removes a small object, so a bad key, bucket or missing write permission shows up when it's saved. */
export async function checkTarget(t: BackupTarget) {
  const s3 = spacesClient(t)
  const Key = `${t.prefix}/.app-deployer-check`
  await s3.send(new PutObjectCommand({Bucket: t.bucket, Key, Body: `checked ${new Date().toISOString()}\n`}))
  await s3.send(new DeleteObjectCommand({Bucket: t.bucket, Key})).catch(() => {})
}

/** Starts a multipart upload and pre-signs a PUT URL for each of `parts` parts. */
export async function startUpload(t: BackupTarget, key: string, parts: number, expiresIn: number) {
  const s3 = spacesClient(t)
  const {UploadId} = await s3.send(
    new CreateMultipartUploadCommand({Bucket: t.bucket, Key: key, ContentType: 'application/octet-stream'}),
  )
  if (!UploadId) throw new Error('Spaces did not start the upload')
  const urls: string[] = []
  for (let n = 1; n <= parts; n++)
    urls.push(await getSignedUrl(s3, new UploadPartCommand({Bucket: t.bucket, Key: key, UploadId, PartNumber: n}), {expiresIn}))
  return {uploadId: UploadId, urls}
}

/** Completes an upload with whatever parts arrived. Returns the object's size. */
export async function finishUpload(t: BackupTarget, key: string, uploadId: string) {
  const s3 = spacesClient(t)
  const parts: CompletedPart[] = []
  let size = 0
  let marker: string | undefined
  for (;;) {
    const r = await s3.send(new ListPartsCommand({Bucket: t.bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker}))
    for (const p of r.Parts ?? []) {
      parts.push({PartNumber: p.PartNumber, ETag: p.ETag})
      size += p.Size ?? 0
    }
    if (!r.IsTruncated) break
    marker = r.NextPartNumberMarker
  }
  if (!parts.length) throw new Error('No parts reached the bucket')
  parts.sort((a, b) => a.PartNumber! - b.PartNumber!)
  await s3.send(
    new CompleteMultipartUploadCommand({Bucket: t.bucket, Key: key, UploadId: uploadId, MultipartUpload: {Parts: parts}}),
  )
  return size
}

export async function abortUpload(t: BackupTarget, key: string, uploadId: string) {
  await spacesClient(t)
    .send(new AbortMultipartUploadCommand({Bucket: t.bucket, Key: key, UploadId: uploadId}))
    .catch(() => {})
}

/** A link that downloads one backup for the next `expiresIn` seconds. */
export function downloadUrl(t: BackupTarget, bucket: string, key: string, expiresIn = 900) {
  const file = key.split('/').pop()!
  return getSignedUrl(
    spacesClient(t),
    new GetObjectCommand({Bucket: bucket, Key: key, ResponseContentDisposition: `attachment; filename="${file}"`}),
    {expiresIn},
  )
}

/** Deletes one backup file from the bucket. Deleting a file that's already gone succeeds. */
export async function deleteObject(t: BackupTarget, bucket: string, key: string) {
  await spacesClient(t).send(new DeleteObjectCommand({Bucket: bucket, Key: key}))
}

/** Every file under the backup prefix, as the bucket has it (not as the dashboard recorded it). */
export async function listObjects(t: BackupTarget) {
  const s3 = spacesClient(t)
  const out: {key: string; size: number; lastModified: Date | null}[] = []
  let token: string | undefined
  do {
    const r = await s3.send(new ListObjectsV2Command({Bucket: t.bucket, Prefix: `${t.prefix}/`, ContinuationToken: token}))
    for (const o of r.Contents ?? []) if (o.Key) out.push({key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ?? null})
    token = r.IsTruncated ? r.NextContinuationToken : undefined
  } while (token)
  return out
}
